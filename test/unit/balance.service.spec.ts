import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { BalanceService } from '../../src/modules/balance/balance.service';
import { LeaveBalance, BalanceSyncStatus } from '../../src/entities/leave-balance.entity';
import { SyncAuditLog } from '../../src/entities/sync-audit-log.entity';
import {
  HcmClientService,
  HcmInsufficientBalanceError,
} from '../../src/modules/hcm-sync/hcm-client.service';

const makeBalance = (overrides: Partial<LeaveBalance> = {}): LeaveBalance => ({
  id: 'bal-1',
  employeeId: 'emp1',
  locationId: 'loc1',
  leaveType: 'ANNUAL',
  balance: 10,
  pendingDeduction: 0,
  hcmBalance: 10,
  syncStatus: BalanceSyncStatus.SYNCED,
  lastSyncedAt: new Date(),
  hcmLastModified: new Date(),
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  get effectiveBalance() { return Number(this.balance) - Number(this.pendingDeduction); },
  ...overrides,
} as LeaveBalance);

/** Build a manager mock that returns separate repos for LeaveBalance and SyncAuditLog */
function buildManager(balSave: jest.Mock, auditSave: jest.Mock, findResult: any) {
  const balRepo = {
    findOne: jest.fn().mockResolvedValue(findResult),
    save: balSave,
    create: jest.fn().mockImplementation((d: any) => ({ ...d })),
  };
  const auditRepo = {
    save: auditSave,
  };
  return {
    getRepository: jest.fn().mockImplementation((entity: any) => {
      const entityName = typeof entity === 'function' ? entity.name : String(entity);
      if (entityName === 'LeaveBalance') return balRepo;
      return auditRepo;
    }),
  };
}

describe('BalanceService', () => {
  let service: BalanceService;
  let balanceRepo: jest.Mocked<Repository<LeaveBalance>>;
  let auditRepo: jest.Mocked<Repository<SyncAuditLog>>;
  let hcmClient: jest.Mocked<HcmClientService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    balanceRepo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation(async (d: any) => d),
      create: jest.fn().mockImplementation((d: any) => d),
    } as any;

    auditRepo = {
      save: jest.fn().mockResolvedValue({}),
    } as any;

    hcmClient = {
      getBalance: jest.fn(),
      submitDeduction: jest.fn(),
      reverseDeduction: jest.fn(),
      fetchBatchBalances: jest.fn(),
    } as any;

    dataSource = {
      transaction: jest.fn(),
    } as any;

    const module = await Test.createTestingModule({
      providers: [
        BalanceService,
        { provide: getRepositoryToken(LeaveBalance), useValue: balanceRepo },
        { provide: getRepositoryToken(SyncAuditLog), useValue: auditRepo },
        { provide: HcmClientService, useValue: hcmClient },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get<BalanceService>(BalanceService);
  });

  // ─── getBalance ───────────────────────────────────────────────────────────

  describe('getBalance', () => {
    it('returns cached balance when fresh', async () => {
      const bal = makeBalance({ lastSyncedAt: new Date() });
      balanceRepo.findOne.mockResolvedValue(bal);

      const result = await service.getBalance('emp1', 'loc1', 'ANNUAL');

      expect(result.balance).toBe(10);
      expect(result.effectiveBalance).toBe(10);
      expect(hcmClient.getBalance).not.toHaveBeenCalled();
    });

    it('refreshes from HCM when balance is stale (>15 min old)', async () => {
      const staleDate = new Date(Date.now() - 20 * 60 * 1000);
      const bal = makeBalance({ lastSyncedAt: staleDate, syncStatus: BalanceSyncStatus.STALE });
      balanceRepo.findOne.mockResolvedValue(bal);
      hcmClient.getBalance.mockResolvedValue({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 12, lastModified: new Date().toISOString(),
      });
      dataSource.transaction.mockImplementation(async (cb: any) => {
        const mgr = buildManager(
          jest.fn().mockImplementation(async (b: any) => b),
          jest.fn().mockResolvedValue({}),
          bal,
        );
        return cb(mgr);
      });

      await service.getBalance('emp1', 'loc1', 'ANNUAL');
      expect(hcmClient.getBalance).toHaveBeenCalledWith('emp1', 'loc1', 'ANNUAL');
    });

    it('refreshes when forceRefresh=true even if fresh', async () => {
      const bal = makeBalance({ lastSyncedAt: new Date() });
      balanceRepo.findOne.mockResolvedValue(bal);
      hcmClient.getBalance.mockResolvedValue({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date().toISOString(),
      });
      dataSource.transaction.mockImplementation(async (cb: any) => {
        const mgr = buildManager(
          jest.fn().mockImplementation(async (b: any) => b),
          jest.fn().mockResolvedValue({}),
          bal,
        );
        return cb(mgr);
      });

      await service.getBalance('emp1', 'loc1', 'ANNUAL', true);
      expect(hcmClient.getBalance).toHaveBeenCalled();
    });

    it('returns stale data if HCM is down (graceful degradation)', async () => {
      const staleDate = new Date(Date.now() - 20 * 60 * 1000);
      const bal = makeBalance({ lastSyncedAt: staleDate });
      balanceRepo.findOne.mockResolvedValue(bal);
      hcmClient.getBalance.mockRejectedValue(new Error('HCM connection refused'));
      dataSource.transaction.mockImplementation(async (cb: any) => {
        const mgr = buildManager(
          jest.fn().mockImplementation(async (b: any) => ({ ...bal, ...b })),
          jest.fn().mockResolvedValue({}),
          bal,
        );
        return cb(mgr);
      });

      const result = await service.getBalance('emp1', 'loc1', 'ANNUAL');
      expect(result).toBeDefined();
    });

    it('throws NotFoundException if balance not found and HCM unavailable', async () => {
      balanceRepo.findOne.mockResolvedValue(null);
      hcmClient.getBalance.mockRejectedValue(new Error('HCM down'));
      dataSource.transaction.mockImplementation(async (cb: any) => {
        const mgr = buildManager(
          jest.fn(),
          jest.fn(),
          null,
        );
        return cb(mgr);
      });

      await expect(service.getBalance('emp1', 'loc1', 'ANNUAL')).rejects.toThrow(NotFoundException);
    });
  });

  // ─── reserveBalance ───────────────────────────────────────────────────────

  describe('reserveBalance', () => {
    it('increases pendingDeduction for valid request', async () => {
      const bal = makeBalance({ balance: 10, pendingDeduction: 0 });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });
      const auditSave = jest.fn().mockResolvedValue({});

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, auditSave, { ...bal }));
      });

      await service.reserveBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1',
      });

      expect(saved.pendingDeduction).toBe(3);
      expect(balSave).toHaveBeenCalledTimes(1);
    });

    it('throws BadRequestException when balance is insufficient', async () => {
      const bal = makeBalance({ balance: 2, pendingDeduction: 0 });
      hcmClient.getBalance.mockResolvedValue({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 2, lastModified: new Date().toISOString(),
      });
      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(jest.fn(), jest.fn(), { ...bal }));
      });

      await expect(service.reserveBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 5, requestId: 'req1',
      })).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when no balance record exists', async () => {
      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(jest.fn(), jest.fn(), null));
      });

      await expect(service.reserveBalance({
        employeeId: 'emp999', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 1, requestId: 'req1',
      })).rejects.toThrow(NotFoundException);
    });

    it('accounts for existing pendingDeductions when checking availability', async () => {
      const bal = makeBalance({ balance: 5, pendingDeduction: 3 }); // only 2 effective
      hcmClient.getBalance.mockResolvedValue({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 5, lastModified: new Date().toISOString(),
      });
      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(jest.fn(), jest.fn(), { ...bal }));
      });

      await expect(service.reserveBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1',
      })).rejects.toThrow(BadRequestException);
    });
  });

  // ─── releaseBalance ───────────────────────────────────────────────────────

  describe('releaseBalance', () => {
    it('decreases pendingDeduction', async () => {
      const bal = makeBalance({ balance: 10, pendingDeduction: 3 });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      await service.releaseBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1',
      });

      expect(saved.pendingDeduction).toBe(0);
    });

    it('does not go below 0 for pendingDeduction', async () => {
      const bal = makeBalance({ balance: 10, pendingDeduction: 1 });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      await service.releaseBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 5, requestId: 'req1',
      });

      expect(saved.pendingDeduction).toBe(0);
    });

    it('does nothing if balance record not found', async () => {
      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(jest.fn(), jest.fn(), null));
      });

      await expect(service.releaseBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 3, requestId: 'req1',
      })).resolves.not.toThrow();
    });
  });

  // ─── commitDeduction ─────────────────────────────────────────────────────

  describe('commitDeduction', () => {
    it('reduces actual balance and clears pending', async () => {
      const bal = makeBalance({ balance: 10, pendingDeduction: 2 });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      await service.commitDeduction({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        days: 2, requestId: 'req1',
      });

      expect(saved.balance).toBe(8);
      expect(saved.pendingDeduction).toBe(0);
      expect(saved.syncStatus).toBe(BalanceSyncStatus.SYNCED);
    });
  });

  // ─── applyBatchUpdate ────────────────────────────────────────────────────

  describe('applyBatchUpdate', () => {
    it('detects conflict when HCM reduces balance below pending deductions', async () => {
      const bal = makeBalance({ balance: 5, pendingDeduction: 4, hcmBalance: 5, hcmLastModified: new Date('2024-01-01') });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      const result = await service.applyBatchUpdate([{
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 2, // HCM reduced to 2, but we have 4 pending → conflict
        lastModified: new Date().toISOString(),
      }]);

      expect(result.conflicts).toBe(1);
      expect(saved.syncStatus).toBe(BalanceSyncStatus.CONFLICT);
    });

    it('applies HCM delta to local balance', async () => {
      const bal = makeBalance({ balance: 10, hcmBalance: 10, pendingDeduction: 0, hcmLastModified: new Date('2024-01-01') });
      let saved: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { saved = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      await service.applyBatchUpdate([{
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 15, // Work anniversary added 5 days
        lastModified: new Date().toISOString(),
      }]);

      expect(saved.balance).toBe(15); // 10 + (15-10) delta
    });

    it('skips records not newer than stored hcmLastModified', async () => {
      const oldDate = new Date('2024-01-01');
      const bal = makeBalance({
        balance: 10, hcmBalance: 10, pendingDeduction: 0,
        hcmLastModified: new Date('2024-06-01'),
        syncStatus: BalanceSyncStatus.SYNCED,
      });
      const balSave = jest.fn();

      dataSource.transaction.mockImplementation(async (cb: any) => {
        return cb(buildManager(balSave, jest.fn().mockResolvedValue({}), { ...bal }));
      });

      const result = await service.applyBatchUpdate([{
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 5, lastModified: oldDate.toISOString(),
      }]);

      expect(result.skipped).toBe(1);
      expect(balSave).not.toHaveBeenCalled();
    });

    it('creates new balance record for unknown employee', async () => {
      let created: any;
      const balSave = jest.fn().mockImplementation(async (b: any) => { created = b; return b; });

      dataSource.transaction.mockImplementation(async (cb: any) => {
        const mgr = {
          getRepository: jest.fn().mockImplementation((entity: any) => {
            if (entity === LeaveBalance) {
              return {
                findOne: jest.fn().mockResolvedValue(null),
                save: balSave,
                create: jest.fn().mockImplementation((d: any) => ({ ...d })),
              };
            }
            return { save: jest.fn().mockResolvedValue({}) };
          }),
        };
        return cb(mgr);
      });

      const result = await service.applyBatchUpdate([{
        employeeId: 'new-emp', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 20, lastModified: new Date().toISOString(),
      }]);

      expect(result.updated).toBe(1);
      expect(created.balance).toBe(20);
    });
  });
});
