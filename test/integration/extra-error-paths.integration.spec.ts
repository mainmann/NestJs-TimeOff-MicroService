import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { MockHcmServer } from '../mocks/mock-hcm-server';
import { LeaveBalance } from '../../src/entities/leave-balance.entity';
import { TimeOffRequest } from '../../src/entities/time-off-request.entity';
import { SyncAuditLog } from '../../src/entities/sync-audit-log.entity';
import { HcmClientService } from '../../src/modules/hcm-sync/hcm-client.service';
import { HcmSyncService } from '../../src/modules/hcm-sync/hcm-sync.service';
import { BalanceService } from '../../src/modules/balance/balance.service';
import { TimeOffService } from '../../src/modules/timeoff/time-off.service';
import { AppController } from '../../src/app.controller';

describe('Extra Error Paths Integration Tests', () => {
  let app: INestApplication;
  let hcmServer: MockHcmServer;
  let hcmPort: number;
  let dataSource: DataSource;

  beforeAll(async () => {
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
                if (key === 'HCM_TIMEOUT_MS') return 100; // short timeout
                if (key === 'HCM_MAX_RETRIES') return 0; // no retries for fast failure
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

  it('fails when startDate is after endDate', async () => {
    // Seed balance so it doesn't 404
    hcmServer.seedBalance({
      employeeId: 'emp1',
      locationId: 'loc1',
      leaveType: 'ANNUAL',
      balance: 10,
      lastModified: new Date().toISOString(),
    });

    const res = await request(app.getHttpServer())
      .post('/api/v1/time-off-requests')
      .send({
        employeeId: 'emp1',
        locationId: 'loc1',
        leaveType: 'ANNUAL',
        startDate: '2025-08-05',
        endDate: '2025-08-01', // Before startDate
        days: 1
      });
    
    // This should fail, but currently might pass because there's no validation
    expect(res.status).toBe(400);
  });

  it('handles HCM server completely down during batch sync', async () => {
    // Stop the mock HCM server
    await hcmServer.stop();

    const res = await request(app.getHttpServer())
      .post('/api/v1/sync/batch')
      .send({})
      .expect(201); // Should still return 201 but with 0 updated

    expect(res.body.updated).toBe(0);
    expect(res.body.skipped).toBeGreaterThanOrEqual(0);

    // Restart server for other tests if any
    hcmPort = await hcmServer.start();
  });
});
