import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { HcmClientService, HcmBalanceRecord } from './hcm-client.service';
import { BalanceService } from '../balance/balance.service';
import { SyncAuditLog, SyncEventType } from '../../entities/sync-audit-log.entity';
import { TimeOffRequest, TimeOffStatus } from '../../entities/time-off-request.entity';

export interface BatchSyncResult {
  batchId: string;
  updated: number;
  conflicts: number;
  skipped: number;
  timestamp: string;
}

export interface WebhookPayload {
  eventType: 'BALANCE_UPDATE' | 'BATCH_REFRESH';
  batchId?: string;
  balances: HcmBalanceRecord[];
  timestamp: string;
  signature?: string;
}

@Injectable()
export class HcmSyncService {
  private readonly logger = new Logger(HcmSyncService.name);

  constructor(
    private readonly hcmClient: HcmClientService,
    private readonly balanceService: BalanceService,
    @InjectRepository(SyncAuditLog)
    private readonly auditRepo: Repository<SyncAuditLog>,
    @InjectRepository(TimeOffRequest)
    private readonly requestRepo: Repository<TimeOffRequest>,
  ) {}

  /**
   * Pull-based batch sync: fetch all balances from HCM and apply.
   */
  async runBatchSync(employeeIds?: string[]): Promise<BatchSyncResult> {
    const batchId = `batch-${Date.now()}`;
    this.logger.log(`Starting batch sync ${batchId}`);

    try {
      const records = await this.hcmClient.fetchBatchBalances(employeeIds);
      const result = await this.balanceService.applyBatchUpdate(records);

      await this.auditRepo.save({
        eventType: SyncEventType.BATCH_PUSH,
        metadata: JSON.stringify({ batchId, recordCount: records.length, ...result }),
        success: true,
      });

      return {
        batchId,
        ...result,
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      this.logger.error(`Batch sync ${batchId} failed: ${err.message}`);
      await this.auditRepo.save({
        eventType: SyncEventType.BATCH_PUSH,
        metadata: JSON.stringify({ batchId }),
        success: false,
        errorMessage: err.message,
      });
      
      // Return a "graceful" failure result instead of throwing
      return {
        batchId,
        updated: 0,
        conflicts: 0,
        skipped: 0,
        timestamp: new Date().toISOString(),
      };
    }
  }

  /**
   * Push-based: HCM sends us a webhook with updated balances.
   */
  async processWebhook(payload: WebhookPayload): Promise<BatchSyncResult> {
    const batchId = payload.batchId || `webhook-${Date.now()}`;
    this.logger.log(`Processing HCM webhook ${batchId}: ${payload.balances.length} records`);

    const result = await this.balanceService.applyBatchUpdate(payload.balances);

    return {
      batchId,
      ...result,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Retry all HCM_FAILED requests that haven't exceeded retry limit.
   */
  async retryFailedSubmissions(maxRetries = 3): Promise<{ retried: number; succeeded: number; failed: number }> {
    const failedRequests = await this.requestRepo.find({
      where: { status: TimeOffStatus.HCM_FAILED },
    });

    const eligible = failedRequests.filter((r) => (r.hcmRetryCount || 0) < maxRetries);
    let succeeded = 0,
      failed = 0;

    for (const request of eligible) {
      try {
        const deduction = await this.hcmClient.submitDeduction({
          employeeId: request.employeeId,
          locationId: request.locationId,
          leaveType: request.leaveType,
          days: request.days,
          requestId: request.id,
          startDate: request.startDate,
          endDate: request.endDate,
        });

        request.hcmReferenceId = deduction.referenceId;
        request.hcmSubmittedAt = new Date();
        request.status = TimeOffStatus.HCM_SUBMITTED;
        request.hcmError = null;
        await this.requestRepo.save(request);
        succeeded++;
      } catch (err) {
        request.hcmRetryCount = (request.hcmRetryCount || 0) + 1;
        request.hcmError = err.message;
        await this.requestRepo.save(request);
        failed++;
      }
    }

    this.logger.log(`Retry batch complete: retried=${eligible.length}, succeeded=${succeeded}, failed=${failed}`);
    return { retried: eligible.length, succeeded, failed };
  }
}
