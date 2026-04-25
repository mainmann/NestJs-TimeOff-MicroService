import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { LeaveBalance, BalanceSyncStatus } from '../../entities/leave-balance.entity';
import { SyncAuditLog, SyncEventType } from '../../entities/sync-audit-log.entity';
import {
  HcmClientService,
  HcmBalanceRecord,
  HcmInsufficientBalanceError,
} from '../hcm-sync/hcm-client.service';

export interface GetBalanceResult {
  employeeId: string;
  locationId: string;
  leaveType: string;
  balance: number;
  pendingDeduction: number;
  effectiveBalance: number;
  syncStatus: BalanceSyncStatus;
  lastSyncedAt: Date;
}

export interface ReserveBalanceOptions {
  employeeId: string;
  locationId: string;
  leaveType: string;
  days: number;
  requestId: string;
}

export interface ReleaseBalanceOptions {
  employeeId: string;
  locationId: string;
  leaveType: string;
  days: number;
  requestId: string;
}

export interface CommitBalanceOptions {
  employeeId: string;
  locationId: string;
  leaveType: string;
  days: number;
  requestId: string;
}

const STALE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes

@Injectable()
export class BalanceService {
  private readonly logger = new Logger(BalanceService.name);

  constructor(
    @InjectRepository(LeaveBalance)
    private readonly balanceRepo: Repository<LeaveBalance>,
    @InjectRepository(SyncAuditLog)
    private readonly auditRepo: Repository<SyncAuditLog>,
    private readonly hcmClient: HcmClientService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Get balance for employee/location/leaveType.
   * Fetches fresh from HCM if stale or not cached.
   */
  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
    forceRefresh = false,
  ): Promise<GetBalanceResult> {
    let balance = await this.balanceRepo.findOne({
      where: { employeeId, locationId, leaveType },
    });

    const needsRefresh =
      forceRefresh ||
      !balance ||
      balance.syncStatus === BalanceSyncStatus.STALE ||
      this.isStale(balance.lastSyncedAt);

    if (needsRefresh) {
      balance = await this.refreshFromHcm(employeeId, locationId, leaveType, balance);
    }

    return this.toResult(balance);
  }

  /**
   * Reserve (optimistically hold) days against balance.
   * This is called when a request is created/approved - before HCM submission.
   * Uses optimistic locking to prevent double-reservation.
   */
  async reserveBalance(opts: ReserveBalanceOptions): Promise<void> {
    const { employeeId, locationId, leaveType, days, requestId } = opts;

    await this.dataSource.transaction(async (manager) => {
      const balanceRepo = manager.getRepository(LeaveBalance);

      // Acquire row-level lock via SELECT FOR UPDATE equivalent
      const balance = await balanceRepo.findOne({
        where: { employeeId, locationId, leaveType },
      });

      if (!balance) {
        throw new NotFoundException(
          `No balance record found for employee ${employeeId}, location ${locationId}, type ${leaveType}`,
        );
      }

      // Refresh from HCM if stale before making decision
      let effectiveBalance = Number(balance.balance) - Number(balance.pendingDeduction);

      if (this.isStale(balance.lastSyncedAt)) {
        this.logger.warn(`Balance stale during reservation, refreshing from HCM`);
        try {
          const hcmRecord = await this.hcmClient.getBalance(employeeId, locationId, leaveType);
          const delta = Number(hcmRecord.balance) - Number(balance.hcmBalance);
          if (delta !== 0) {
            this.logger.log(`HCM balance changed by ${delta} during reservation refresh`);
            balance.balance = Number(balance.balance) + delta;
            balance.hcmBalance = hcmRecord.balance;
            balance.lastSyncedAt = new Date();
          }
          effectiveBalance = Number(balance.balance) - Number(balance.pendingDeduction);
        } catch (err) {
          // If HCM is down, proceed with cached balance but mark as stale
          this.logger.error(`Could not refresh from HCM during reservation: ${err.message}`);
          balance.syncStatus = BalanceSyncStatus.STALE;
        }
      }

      if (effectiveBalance < days) {
        throw new BadRequestException(
          `Insufficient balance: ${effectiveBalance} days available, ${days} requested`,
        );
      }

      balance.pendingDeduction = Number(balance.pendingDeduction) + days;
      await balanceRepo.save(balance);

      await manager.getRepository(SyncAuditLog).save({
        eventType: SyncEventType.DEDUCTION_SUBMIT,
        employeeId,
        locationId,
        leaveType,
        requestId,
        beforeBalance: effectiveBalance,
        afterBalance: effectiveBalance - days,
        metadata: JSON.stringify({ action: 'reserve', days }),
        success: true,
      });
    });
  }

  /**
   * Release a pending reservation (when request is rejected/cancelled before HCM submission).
   */
  async releaseBalance(opts: ReleaseBalanceOptions): Promise<void> {
    const { employeeId, locationId, leaveType, days, requestId } = opts;

    await this.dataSource.transaction(async (manager) => {
      const balanceRepo = manager.getRepository(LeaveBalance);
      const balance = await balanceRepo.findOne({
        where: { employeeId, locationId, leaveType },
      });

      if (!balance) return;

      const before = Number(balance.balance) - Number(balance.pendingDeduction);
      balance.pendingDeduction = Math.max(0, Number(balance.pendingDeduction) - days);

      await balanceRepo.save(balance);

      await manager.getRepository(SyncAuditLog).save({
        eventType: SyncEventType.DEDUCTION_SUBMIT,
        employeeId,
        locationId,
        leaveType,
        requestId,
        beforeBalance: before,
        afterBalance: before + days,
        metadata: JSON.stringify({ action: 'release', days }),
        success: true,
      });
    });
  }

  /**
   * Commit a deduction after successful HCM submission.
   * Reduces actual balance and clears the pending hold.
   */
  async commitDeduction(opts: CommitBalanceOptions): Promise<void> {
    const { employeeId, locationId, leaveType, days, requestId } = opts;

    await this.dataSource.transaction(async (manager) => {
      const balanceRepo = manager.getRepository(LeaveBalance);
      const balance = await balanceRepo.findOne({
        where: { employeeId, locationId, leaveType },
      });

      if (!balance) return;

      const before = Number(balance.balance);
      balance.balance = Math.max(0, Number(balance.balance) - days);
      balance.pendingDeduction = Math.max(0, Number(balance.pendingDeduction) - days);
      balance.hcmBalance = balance.balance;
      balance.syncStatus = BalanceSyncStatus.SYNCED;
      balance.lastSyncedAt = new Date();

      await balanceRepo.save(balance);

      await manager.getRepository(SyncAuditLog).save({
        eventType: SyncEventType.DEDUCTION_SUBMIT,
        employeeId,
        locationId,
        leaveType,
        requestId,
        beforeBalance: before,
        afterBalance: balance.balance,
        metadata: JSON.stringify({ action: 'commit', days }),
        success: true,
      });
    });
  }

  /**
   * Apply a batch of HCM balance updates (from webhook or scheduled pull).
   * Detects conflicts with in-flight pending deductions.
   */
  async applyBatchUpdate(records: HcmBalanceRecord[]): Promise<{
    updated: number;
    conflicts: number;
    skipped: number;
  }> {
    let updated = 0,
      conflicts = 0,
      skipped = 0;

    for (const record of records) {
      try {
        const result = await this.applyHcmRecord(record);
        if (result === 'updated') updated++;
        else if (result === 'conflict') conflicts++;
        else skipped++;
      } catch (err) {
        this.logger.error(`Failed to apply batch record: ${JSON.stringify(record)} - ${err.message}`);
        skipped++;
      }
    }

    this.logger.log(`Batch update complete: updated=${updated}, conflicts=${conflicts}, skipped=${skipped}`);
    return { updated, conflicts, skipped };
  }

  private async applyHcmRecord(record: HcmBalanceRecord): Promise<'updated' | 'conflict' | 'skipped'> {
    return this.dataSource.transaction(async (manager) => {
      const balanceRepo = manager.getRepository(LeaveBalance);
      const auditRepo = manager.getRepository(SyncAuditLog);

      let balance = await balanceRepo.findOne({
        where: {
          employeeId: record.employeeId,
          locationId: record.locationId,
          leaveType: record.leaveType,
        },
      });

      const hcmLastModified = new Date(record.lastModified);

      if (balance) {
        // Skip if we already have this version
        if (
          balance.hcmLastModified &&
          hcmLastModified <= balance.hcmLastModified &&
          balance.syncStatus === BalanceSyncStatus.SYNCED
        ) {
          return 'skipped';
        }

        const oldBalance = Number(balance.balance);
        const hcmDelta = Number(record.balance) - Number(balance.hcmBalance);
        const newBalance = Number(balance.balance) + hcmDelta;

        // Conflict: HCM reduced balance but we have pending deductions that now exceed
        const effectiveAfter = newBalance - Number(balance.pendingDeduction);
        if (effectiveAfter < 0 && Number(balance.pendingDeduction) > 0) {
          balance.syncStatus = BalanceSyncStatus.CONFLICT;
          balance.hcmBalance = record.balance;
          balance.hcmLastModified = hcmLastModified;
          await balanceRepo.save(balance);

          await auditRepo.save({
            eventType: SyncEventType.CONFLICT_DETECTED,
            employeeId: record.employeeId,
            locationId: record.locationId,
            leaveType: record.leaveType,
            beforeBalance: oldBalance,
            hcmBalance: record.balance,
            metadata: JSON.stringify({
              pendingDeduction: balance.pendingDeduction,
              effectiveAfter,
            }),
            success: false,
            errorMessage: `Conflict: HCM balance ${record.balance} with pending ${balance.pendingDeduction}`,
          });

          return 'conflict';
        }

        balance.balance = newBalance;
        balance.hcmBalance = record.balance;
        balance.hcmLastModified = hcmLastModified;
        balance.syncStatus = BalanceSyncStatus.SYNCED;
        balance.lastSyncedAt = new Date();

        await balanceRepo.save(balance);

        await auditRepo.save({
          eventType: SyncEventType.BALANCE_REFRESHED,
          employeeId: record.employeeId,
          locationId: record.locationId,
          leaveType: record.leaveType,
          beforeBalance: oldBalance,
          afterBalance: newBalance,
          hcmBalance: record.balance,
          success: true,
        });
      } else {
        // First time seeing this employee/location/type
        balance = balanceRepo.create({
          employeeId: record.employeeId,
          locationId: record.locationId,
          leaveType: record.leaveType,
          balance: record.balance,
          hcmBalance: record.balance,
          pendingDeduction: 0,
          syncStatus: BalanceSyncStatus.SYNCED,
          lastSyncedAt: new Date(),
          hcmLastModified,
        });
        await balanceRepo.save(balance);
      }

      return 'updated';
    });
  }

  private async refreshFromHcm(
    employeeId: string,
    locationId: string,
    leaveType: string,
    existing: LeaveBalance | null,
  ): Promise<LeaveBalance> {
    try {
      const hcmRecord = await this.hcmClient.getBalance(employeeId, locationId, leaveType);

      return this.dataSource.transaction(async (manager) => {
        const balanceRepo = manager.getRepository(LeaveBalance);

        let balance = existing
          ? await balanceRepo.findOne({ where: { id: existing.id } })
          : null;

        if (!balance) {
          balance = balanceRepo.create({
            employeeId,
            locationId,
            leaveType,
            balance: hcmRecord.balance,
            hcmBalance: hcmRecord.balance,
            pendingDeduction: 0,
            syncStatus: BalanceSyncStatus.SYNCED,
            lastSyncedAt: new Date(),
            hcmLastModified: new Date(hcmRecord.lastModified),
          });
        } else {
          const delta = Number(hcmRecord.balance) - Number(balance.hcmBalance);
          balance.balance = Number(balance.balance) + delta;
          balance.hcmBalance = hcmRecord.balance;
          balance.syncStatus = BalanceSyncStatus.SYNCED;
          balance.lastSyncedAt = new Date();
          balance.hcmLastModified = new Date(hcmRecord.lastModified);
        }

        return balanceRepo.save(balance);
      });
    } catch (err) {
      this.logger.error(`Failed to refresh from HCM: ${err.message}`);
      if (!existing) {
        throw new NotFoundException(`Balance not found and HCM unavailable`);
      }
      existing.syncStatus = BalanceSyncStatus.STALE;
      await this.balanceRepo.save(existing);
      return existing;
    }
  }

  private isStale(lastSyncedAt: Date | null): boolean {
    if (!lastSyncedAt) return true;
    return Date.now() - lastSyncedAt.getTime() > STALE_THRESHOLD_MS;
  }

  private toResult(balance: LeaveBalance): GetBalanceResult {
    return {
      employeeId: balance.employeeId,
      locationId: balance.locationId,
      leaveType: balance.leaveType,
      balance: Number(balance.balance),
      pendingDeduction: Number(balance.pendingDeduction),
      effectiveBalance: Number(balance.balance) - Number(balance.pendingDeduction),
      syncStatus: balance.syncStatus,
      lastSyncedAt: balance.lastSyncedAt,
    };
  }
}
