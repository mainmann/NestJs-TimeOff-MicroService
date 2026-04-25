import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LeaveBalance } from './entities/leave-balance.entity';
import { TimeOffRequest } from './entities/time-off-request.entity';
import { SyncAuditLog } from './entities/sync-audit-log.entity';
import { HcmClientService } from './modules/hcm-sync/hcm-client.service';
import { HcmSyncService } from './modules/hcm-sync/hcm-sync.service';
import { BalanceService } from './modules/balance/balance.service';
import { TimeOffService } from './modules/timeoff/time-off.service';
import { AppController } from './app.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'sqljs',
        location: config.get<string>('DB_PATH', 'timeoff.db'),
        autoSave: true,
        synchronize: true,
        entities: [LeaveBalance, TimeOffRequest, SyncAuditLog],
        logging: config.get<string>('NODE_ENV') === 'development',
      }),
    }),
    TypeOrmModule.forFeature([LeaveBalance, TimeOffRequest, SyncAuditLog]),
  ],
  controllers: [AppController],
  providers: [HcmClientService, HcmSyncService, BalanceService, TimeOffService],
})
export class AppModule {}
