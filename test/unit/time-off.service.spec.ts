import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { TimeOffService } from '../../src/modules/timeoff/time-off.service';
import { TimeOffRequest, TimeOffStatus } from '../../src/entities/time-off-request.entity';
import { SyncAuditLog } from '../../src/entities/sync-audit-log.entity';
import { BalanceService } from '../../src/modules/balance/balance.service';
import {
  HcmClientService,
  HcmInsufficientBalanceError,
  HcmInvalidDimensionError,
} from '../../src/modules/hcm-sync/hcm-client.service';
import { BalanceSyncStatus } from '../../src/entities/leave-balance.entity';

const makeRequest = (overrides: Partial<TimeOffRequest> = {}): TimeOffRequest => ({
  id: 'req-1',
  employeeId: 'emp1',
  locationId: 'loc1',
  leaveType: 'ANNUAL',
  startDate: '2025-08-01',
  endDate: '2025-08-05',
  days: 3,
  status: TimeOffStatus.PENDING,
  managerId: null,
  rejectionReason: null,
  hcmReferenceId: null,
  hcmError: null,
  approvedAt: null,
  hcmSubmittedAt: null,
  hcmRetryCount: 0,
  notes: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
} as TimeOffRequest);

const makeBalance = () => ({
  employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
  balance: 10, pendingDeduction: 0, effectiveBalance: 10,
  syncStatus: BalanceSyncStatus.SYNCED, lastSyncedAt: new Date(),
});

describe('TimeOffService', () => {
  let service: TimeOffService;
  let requestRepo: jest.Mocked<Repository<TimeOffRequest>>;
  let auditRepo: jest.Mocked<Repository<SyncAuditLog>>;
  let balanceService: jest.Mocked<BalanceService>;
  let hcmClient: jest.Mocked<HcmClientService>;
  let dataSource: jest.Mocked<DataSource>;

  beforeEach(async () => {
    requestRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn().mockImplementation((d) => d),
      save: jest.fn().mockImplementation(async (d) => ({ ...d, id: d.id || 'new-id' })),
    } as any;

    auditRepo = { save: jest.fn().mockResolvedValue({}) } as any;

    balanceService = {
      getBalance: jest.fn().mockResolvedValue(makeBalance()),
      reserveBalance: jest.fn().mockResolvedValue(undefined),
      releaseBalance: jest.fn().mockResolvedValue(undefined),
      commitDeduction: jest.fn().mockResolvedValue(undefined),
    } as any;

    hcmClient = {
      getBalance: jest.fn(),
      submitDeduction: jest.fn().mockResolvedValue({
        success: true, referenceId: 'hcm-ref-001', remainingBalance: 7,
      }),
      reverseDeduction: jest.fn().mockResolvedValue(undefined),
      fetchBatchBalances: jest.fn(),
    } as any;

    dataSource = { transaction: jest.fn() } as any;

    const module = await Test.createTestingModule({
      providers: [
        TimeOffService,
        { provide: getRepositoryToken(TimeOffRequest), useValue: requestRepo },
        { provide: getRepositoryToken(SyncAuditLog), useValue: auditRepo },
        { provide: BalanceService, useValue: balanceService },
        { provide: HcmClientService, useValue: hcmClient },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get<TimeOffService>(TimeOffService);
  });

  // ─── createRequest ─────────────────────────────────────────────────────────

  describe('createRequest', () => {
    it('creates a PENDING request when balance is sufficient', async () => {
      balanceService.getBalance.mockResolvedValue({ ...makeBalance(), effectiveBalance: 10 });
      const dto = { employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        startDate: '2025-08-01', endDate: '2025-08-03', days: 3 };

      const result = await service.createRequest(dto);

      expect(result.status).toBe(TimeOffStatus.PENDING);
      expect(requestRepo.save).toHaveBeenCalled();
    });

    it('throws BadRequestException when days=0', async () => {
      await expect(service.createRequest({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        startDate: '2025-08-01', endDate: '2025-08-01', days: 0,
      })).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when balance insufficient', async () => {
      balanceService.getBalance.mockResolvedValue({ ...makeBalance(), effectiveBalance: 2 });

      await expect(service.createRequest({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        startDate: '2025-08-01', endDate: '2025-08-05', days: 5,
      })).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException for negative days', async () => {
      await expect(service.createRequest({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        startDate: '2025-08-01', endDate: '2025-08-01', days: -1,
      })).rejects.toThrow(BadRequestException);
    });
  });

  // ─── approveRequest ────────────────────────────────────────────────────────

  describe('approveRequest', () => {
    it('reserves balance, approves, and submits to HCM', async () => {
      const req = makeRequest();
      requestRepo.findOne
        .mockResolvedValueOnce(req)
        .mockResolvedValueOnce({ ...req, status: TimeOffStatus.HCM_SUBMITTED });

      const result = await service.approveRequest('req-1', { managerId: 'mgr1' });

      expect(balanceService.reserveBalance).toHaveBeenCalledWith({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL', days: 3, requestId: 'req-1',
      });
      expect(hcmClient.submitDeduction).toHaveBeenCalled();
      expect(balanceService.commitDeduction).toHaveBeenCalled();
    });

    it('throws ConflictException if request not in PENDING status', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: TimeOffStatus.APPROVED }));

      await expect(service.approveRequest('req-1', { managerId: 'mgr1' }))
        .rejects.toThrow(ConflictException);
    });

    it('sets status to HCM_FAILED and releases balance on HCM insufficient balance', async () => {
      const req = makeRequest();
      requestRepo.findOne
        .mockResolvedValueOnce(req)
        .mockResolvedValueOnce({ ...req, status: TimeOffStatus.HCM_FAILED });
      hcmClient.submitDeduction.mockRejectedValue(
        new HcmInsufficientBalanceError(1, 3)
      );

      await service.approveRequest('req-1', { managerId: 'mgr1' });

      expect(balanceService.releaseBalance).toHaveBeenCalled();
    });

    it('sets status to HCM_FAILED on HCM invalid dimension error', async () => {
      const req = makeRequest();
      requestRepo.findOne
        .mockResolvedValueOnce(req)
        .mockResolvedValueOnce({ ...req, status: TimeOffStatus.HCM_FAILED });
      hcmClient.submitDeduction.mockRejectedValue(
        new HcmInvalidDimensionError('Invalid location')
      );

      await service.approveRequest('req-1', { managerId: 'mgr1' });

      expect(balanceService.releaseBalance).toHaveBeenCalled();
    });

    it('keeps balance reserved on transient HCM error (for retry)', async () => {
      const req = makeRequest();
      requestRepo.findOne
        .mockResolvedValueOnce(req)
        .mockResolvedValueOnce({ ...req, status: TimeOffStatus.HCM_FAILED });
      hcmClient.submitDeduction.mockRejectedValue(new Error('Network timeout'));

      await service.approveRequest('req-1', { managerId: 'mgr1' });

      // Balance should NOT be released for transient errors
      expect(balanceService.releaseBalance).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for non-existent request', async () => {
      requestRepo.findOne.mockResolvedValue(null);

      await expect(service.approveRequest('req-999', { managerId: 'mgr1' }))
        .rejects.toThrow(NotFoundException);
    });
  });

  // ─── rejectRequest ────────────────────────────────────────────────────────

  describe('rejectRequest', () => {
    it('releases balance and sets REJECTED status', async () => {
      const req = makeRequest({ status: TimeOffStatus.APPROVED });
      requestRepo.findOne.mockResolvedValue(req);

      const result = await service.rejectRequest('req-1', { managerId: 'mgr1', reason: 'Busy period' });

      expect(balanceService.releaseBalance).toHaveBeenCalled();
      expect(requestRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: TimeOffStatus.REJECTED, rejectionReason: 'Busy period' })
      );
    });

    it('rejects PENDING request without releasing balance (not yet reserved)', async () => {
      const req = makeRequest({ status: TimeOffStatus.PENDING });
      requestRepo.findOne.mockResolvedValue(req);

      await service.rejectRequest('req-1', { managerId: 'mgr1', reason: 'Policy' });

      expect(balanceService.releaseBalance).not.toHaveBeenCalled();
    });

    it('throws ConflictException if already cancelled/rejected', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: TimeOffStatus.CANCELLED }));

      await expect(service.rejectRequest('req-1', { managerId: 'mgr1', reason: 'x' }))
        .rejects.toThrow(ConflictException);
    });
  });

  // ─── cancelRequest ────────────────────────────────────────────────────────

  describe('cancelRequest', () => {
    it('releases pending reservation for APPROVED request without HCM ref', async () => {
      const req = makeRequest({ status: TimeOffStatus.APPROVED, hcmReferenceId: null });
      requestRepo.findOne.mockResolvedValue(req);

      await service.cancelRequest('req-1', 'emp1');

      expect(balanceService.releaseBalance).toHaveBeenCalled();
    });

    it('calls HCM reversal for request already submitted to HCM', async () => {
      const req = makeRequest({ status: TimeOffStatus.HCM_SUBMITTED, hcmReferenceId: 'hcm-ref-001' });
      requestRepo.findOne.mockResolvedValue(req);

      await service.cancelRequest('req-1', 'emp1');

      expect(hcmClient.reverseDeduction).toHaveBeenCalledWith('hcm-ref-001', 'req-1');
    });

    it('throws BadRequestException if employee tries to cancel another employee request', async () => {
      const req = makeRequest({ employeeId: 'emp2' });
      requestRepo.findOne.mockResolvedValue(req);

      await expect(service.cancelRequest('req-1', 'emp1'))
        .rejects.toThrow(BadRequestException);
    });

    it('proceeds with cancellation even if HCM reversal fails (flags for manual review)', async () => {
      const req = makeRequest({ status: TimeOffStatus.HCM_SUBMITTED, hcmReferenceId: 'hcm-ref-001' });
      requestRepo.findOne.mockResolvedValue(req);
      hcmClient.reverseDeduction.mockRejectedValue(new Error('HCM down'));

      // Should not throw - saves cancellation and logs audit
      await expect(service.cancelRequest('req-1', 'emp1')).resolves.not.toThrow();
      expect(auditRepo.save).toHaveBeenCalled();
    });

    it('throws ConflictException for HCM_SUBMITTED requests that cannot be cancelled', async () => {
      // HCM_SUBMITTED CAN be cancelled (reversal), REJECTED cannot
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: TimeOffStatus.REJECTED }));

      await expect(service.cancelRequest('req-1', 'emp1'))
        .rejects.toThrow(ConflictException);
    });
  });

  // ─── retryHcmSubmission ───────────────────────────────────────────────────

  describe('retryHcmSubmission', () => {
    it('submits to HCM and marks HCM_SUBMITTED on success', async () => {
      const req = makeRequest({ status: TimeOffStatus.HCM_FAILED, hcmRetryCount: 1 });
      requestRepo.findOne
        .mockResolvedValueOnce(req)
        .mockResolvedValueOnce({ ...req, status: TimeOffStatus.HCM_SUBMITTED });

      await service.retryHcmSubmission('req-1');

      expect(hcmClient.submitDeduction).toHaveBeenCalled();
    });

    it('throws ConflictException if request is not in HCM_FAILED status', async () => {
      requestRepo.findOne.mockResolvedValue(makeRequest({ status: TimeOffStatus.APPROVED }));

      await expect(service.retryHcmSubmission('req-1')).rejects.toThrow(ConflictException);
    });
  });

  // ─── listRequests ─────────────────────────────────────────────────────────

  describe('listRequests', () => {
    it('returns all requests for an employee', async () => {
      const reqs = [makeRequest(), makeRequest({ id: 'req-2' })];
      requestRepo.find.mockResolvedValue(reqs);

      const result = await service.listRequests('emp1');
      expect(result).toHaveLength(2);
    });

    it('filters by status when provided', async () => {
      requestRepo.find.mockResolvedValue([makeRequest({ status: TimeOffStatus.APPROVED })]);

      await service.listRequests('emp1', TimeOffStatus.APPROVED);
      expect(requestRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { employeeId: 'emp1', status: TimeOffStatus.APPROVED } })
      );
    });
  });
});
