import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { MockHcmServer } from '../mocks/mock-hcm-server';
import { LeaveBalance, BalanceSyncStatus } from '../../src/entities/leave-balance.entity';
import { TimeOffRequest, TimeOffStatus } from '../../src/entities/time-off-request.entity';
import { SyncAuditLog } from '../../src/entities/sync-audit-log.entity';
import { HcmClientService } from '../../src/modules/hcm-sync/hcm-client.service';
import { HcmSyncService } from '../../src/modules/hcm-sync/hcm-sync.service';
import { BalanceService } from '../../src/modules/balance/balance.service';
import { TimeOffService } from '../../src/modules/timeoff/time-off.service';
import { AppController } from '../../src/app.controller';

describe('Integration Tests (with real Mock HCM + in-memory SQLite)', () => {
  let app: INestApplication;
  let hcmServer: MockHcmServer;
  let hcmPort: number;
  let dataSource: DataSource;

  beforeAll(async () => {
    // Start mock HCM server
    hcmServer = new MockHcmServer({ port: 0, returnBalanceErrors: true });
    hcmPort = await hcmServer.start();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        TypeOrmModule.forRoot({
          type: 'sqljs',
          synchronize: true,
          dropSchema: true,
          entities: [LeaveBalance, TimeOffRequest, SyncAuditLog],
          location: ':memory:',
          autoSave: false,
        }),
        TypeOrmModule.forFeature([LeaveBalance, TimeOffRequest, SyncAuditLog]),
      ],
      controllers: [AppController],
      providers: [
        {
          provide: HcmClientService,
          useFactory: () => {
            const configService: any = {
              get: (key: string, def: any) => {
                if (key === 'HCM_BASE_URL') return `http://localhost:${hcmPort}`;
                if (key === 'HCM_TIMEOUT_MS') return 5000;
                if (key === 'HCM_MAX_RETRIES') return 2;
                if (key === 'HCM_API_KEY') return 'test-key';
                return def;
              },
            };
            return new HcmClientService(configService);
          },
        },
        BalanceService,
        TimeOffService,
        HcmSyncService,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    dataSource = moduleRef.get<DataSource>(DataSource);
  });

  afterAll(async () => {
    await app.close();
    await hcmServer.stop();
  });

  beforeEach(() => {
    hcmServer.reset();
  });

  // ─── Full lifecycle ────────────────────────────────────────────────────────

  describe('Full request lifecycle: create → approve → HCM submit', () => {
    it('creates request, approves it, and deducts balance via HCM', async () => {
      hcmServer.seedBalance({
        employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date().toISOString(),
      });

      // 1. Check balance
      const balRes = await request(app.getHttpServer())
        .get('/api/v1/balances/emp1/loc1/ANNUAL?refresh=true')
        .expect(200);
      expect(balRes.body.balance).toBe(10);

      // 2. Create time-off request
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/time-off-requests')
        .send({ employeeId: 'emp1', locationId: 'loc1', leaveType: 'ANNUAL',
          startDate: '2025-08-01', endDate: '2025-08-03', days: 3 })
        .expect(201);
      const reqId = createRes.body.id;
      expect(createRes.body.status).toBe('PENDING');

      // 3. Approve
      const approveRes = await request(app.getHttpServer())
        .put(`/api/v1/time-off-requests/${reqId}/approve`)
        .send({ managerId: 'mgr1' })
        .expect(200);
      expect(approveRes.body.status).toBe('HCM_SUBMITTED');
      expect(approveRes.body.hcmReferenceId).toBeDefined();

      // 4. Verify balance in HCM was reduced
      const hcmBalance = hcmServer.getBalance('emp1', 'loc1', 'ANNUAL');
      expect(hcmBalance.balance).toBe(7);

      // 5. Verify local balance reflects deduction
      const finalBalance = await request(app.getHttpServer())
        .get('/api/v1/balances/emp1/loc1/ANNUAL')
        .expect(200);
      expect(finalBalance.body.balance).toBe(7);
      expect(finalBalance.body.pendingDeduction).toBe(0);
    });
  });

  // ─── HCM Insufficient Balance ─────────────────────────────────────────────

  describe('HCM reports insufficient balance (sync gap scenario)', () => {
    it('releases reservation when HCM rejects deduction for insufficient balance', async () => {
      // Seed HCM with only 1 day but our local cache shows 5
      hcmServer.seedBalance({
        employeeId: 'emp2', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 1, lastModified: new Date().toISOString(), // HCM has 1
      });

      // Manually seed local balance with stale 5 days
      const balanceRepo = dataSource.getRepository(LeaveBalance);
      await balanceRepo.save({
        employeeId: 'emp2', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 5, hcmBalance: 5, pendingDeduction: 0,
        syncStatus: BalanceSyncStatus.SYNCED,
        lastSyncedAt: new Date(), // fresh cache
        hcmLastModified: new Date(),
      });

      // Create request (looks fine locally)
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/time-off-requests')
        .send({ employeeId: 'emp2', locationId: 'loc1', leaveType: 'ANNUAL',
          startDate: '2025-08-01', endDate: '2025-08-03', days: 3 })
        .expect(201);
      const reqId = createRes.body.id;

      // Approve - will fail at HCM
      await request(app.getHttpServer())
        .put(`/api/v1/time-off-requests/${reqId}/approve`)
        .send({ managerId: 'mgr1' })
        .expect(200);

      // Request should be HCM_FAILED
      const req = await request(app.getHttpServer())
        .get(`/api/v1/time-off-requests/${reqId}`)
        .expect(200);
      expect(req.body.status).toBe('HCM_FAILED');

      // Pending deduction should be released
      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp2', locationId: 'loc1', leaveType: 'ANNUAL' } });
      expect(Number(bal.pendingDeduction)).toBe(0);
    });
  });

  // ─── Work Anniversary Bonus (external HCM change) ────────────────────────

  describe('Work anniversary bonus - external HCM balance change', () => {
    it('picks up HCM balance increase via batch sync', async () => {
      hcmServer.seedBalance({
        employeeId: 'emp3', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date(Date.now() - 1000).toISOString(),
      });

      // Initial load
      await request(app.getHttpServer())
        .get('/api/v1/balances/emp3/loc1/ANNUAL?refresh=true')
        .expect(200);

      // HCM applies anniversary bonus externally
      hcmServer.applyAnniversaryBonus('emp3', 'loc1', 'ANNUAL', 5);

      // Trigger batch sync
      const syncRes = await request(app.getHttpServer())
        .post('/api/v1/sync/batch')
        .send({})
        .expect(201);

      expect(syncRes.body.updated).toBeGreaterThanOrEqual(1);

      // Local balance should now reflect the bonus
      const balRes = await request(app.getHttpServer())
        .get('/api/v1/balances/emp3/loc1/ANNUAL')
        .expect(200);
      expect(balRes.body.balance).toBe(15); // 10 + 5 bonus
    });

    it('detects conflict when anniversary bonus arrives with pending deduction', async () => {
      hcmServer.seedBalance({
        employeeId: 'emp4', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 3, lastModified: new Date(Date.now() - 5000).toISOString(),
      });

      // Load balance
      await request(app.getHttpServer())
        .get('/api/v1/balances/emp4/loc1/ANNUAL?refresh=true');

      // Create and approve request to create pending deduction
      const createRes = await request(app.getHttpServer())
        .post('/api/v1/time-off-requests')
        .send({ employeeId: 'emp4', locationId: 'loc1', leaveType: 'ANNUAL',
          startDate: '2025-08-01', endDate: '2025-08-03', days: 3 })
        .expect(201);

      // Reserve the balance
      const balanceRepo = dataSource.getRepository(LeaveBalance);
      await balanceRepo.update(
        { employeeId: 'emp4', locationId: 'loc1', leaveType: 'ANNUAL' },
        { pendingDeduction: 3 },
      );

      // HCM independently reduces balance (e.g., manual correction)
      hcmServer.setBalance('emp4', 'loc1', 'ANNUAL', 1); // now only 1 day

      // Webhook comes in with the reduced balance
      const webhookRes = await request(app.getHttpServer())
        .post('/api/v1/sync/webhook')
        .send({
          eventType: 'BALANCE_UPDATE',
          balances: [{
            employeeId: 'emp4', locationId: 'loc1', leaveType: 'ANNUAL',
            balance: 1, lastModified: new Date().toISOString(),
          }],
          timestamp: new Date().toISOString(),
        })
        .expect(200);

      expect(webhookRes.body.conflicts).toBe(1);

      // Balance should be marked as CONFLICT
      const bal = await balanceRepo.findOne({ where: { employeeId: 'emp4', locationId: 'loc1', leaveType: 'ANNUAL' } });
      expect(bal.syncStatus).toBe(BalanceSyncStatus.CONFLICT);
    });
  });

  // ─── Cancellation ────────────────────────────────────────────────────────

  describe('Cancellation flow', () => {
    it('reverses HCM deduction when approved+submitted request is cancelled', async () => {
      hcmServer.seedBalance({
        employeeId: 'emp5', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date().toISOString(),
      });

      const createRes = await request(app.getHttpServer())
        .post('/api/v1/time-off-requests')
        .send({ employeeId: 'emp5', locationId: 'loc1', leaveType: 'ANNUAL',
          startDate: '2025-08-01', endDate: '2025-08-02', days: 2 })
        .expect(201);
      const reqId = createRes.body.id;

      await request(app.getHttpServer())
        .put(`/api/v1/time-off-requests/${reqId}/approve`)
        .send({ managerId: 'mgr1' });

      // Cancel
      await request(app.getHttpServer())
        .delete(`/api/v1/time-off-requests/${reqId}?employeeId=emp5`)
        .expect(200);

      // Balance should be restored in HCM
      // (Mock HCM server reversal re-credits the days)
      const reqLog = hcmServer.getRequestLog();
      expect(reqLog.some((r) => r.method === 'DELETE')).toBe(true);
    });
  });

  // ─── Batch Sync ─────────────────────────────────────────────────────────

  describe('Batch sync', () => {
    it('syncs multiple employees in one batch', async () => {
      for (let i = 1; i <= 5; i++) {
        hcmServer.seedBalance({
          employeeId: `batch-emp-${i}`, locationId: 'loc1', leaveType: 'ANNUAL',
          balance: i * 3, lastModified: new Date().toISOString(),
        });
      }

      const res = await request(app.getHttpServer())
        .post('/api/v1/sync/batch')
        .send({})
        .expect(201);

      expect(res.body.updated).toBeGreaterThanOrEqual(5);
    });

    it('syncs only specified employee IDs when provided', async () => {
      hcmServer.seedBalance({
        employeeId: 'targeted-emp', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 7, lastModified: new Date().toISOString(),
      });

      const res = await request(app.getHttpServer())
        .post('/api/v1/sync/batch')
        .send({ employeeIds: ['targeted-emp'] })
        .expect(201);

      expect(res.body.updated).toBeGreaterThanOrEqual(1);
    });
  });

  // ─── Retry logic ─────────────────────────────────────────────────────────

  describe('Retry failed HCM submissions', () => {
    it('retries HCM_FAILED requests and marks them submitted on success', async () => {
      hcmServer.seedBalance({
        employeeId: 'retry-emp', locationId: 'loc1', leaveType: 'ANNUAL',
        balance: 10, lastModified: new Date().toISOString(),
      });

      // Manually insert a failed request
      const requestRepo = dataSource.getRepository(TimeOffRequest);
      const failedReq = requestRepo.create({
        employeeId: 'retry-emp', locationId: 'loc1', leaveType: 'ANNUAL',
        startDate: '2025-08-01', endDate: '2025-08-02', days: 1,
        status: TimeOffStatus.HCM_FAILED, hcmRetryCount: 1,
      });
      await requestRepo.save(failedReq);

      const res = await request(app.getHttpServer())
        .post('/api/v1/sync/retry-failed')
        .send({})
        .expect(201);

      expect(res.body.retried).toBeGreaterThanOrEqual(1);
      expect(res.body.succeeded).toBeGreaterThanOrEqual(1);
    });
  });

  // ─── Health check ─────────────────────────────────────────────────────────

  it('health endpoint returns ok', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
  });
});
