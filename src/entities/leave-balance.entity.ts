import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  VersionColumn,
} from 'typeorm';

export enum BalanceSyncStatus {
  SYNCED = 'SYNCED',
  PENDING = 'PENDING',
  STALE = 'STALE',
  CONFLICT = 'CONFLICT',
}

@Entity('leave_balances')
@Index(['employeeId', 'locationId', 'leaveType'], { unique: true })
export class LeaveBalance {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'employee_id' })
  @Index()
  employeeId: string;

  @Column({ name: 'location_id' })
  @Index()
  locationId: string;

  @Column({ name: 'leave_type' })
  leaveType: string;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  balance: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0, name: 'pending_deduction' })
  pendingDeduction: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0, name: 'hcm_balance' })
  hcmBalance: number;

  @Column({
    type: 'text',
    default: BalanceSyncStatus.PENDING,
    name: 'sync_status',
  })
  syncStatus: BalanceSyncStatus;

  @Column({ type: 'datetime', nullable: true, name: 'last_synced_at' })
  lastSyncedAt: Date;

  @Column({ type: 'datetime', nullable: true, name: 'hcm_last_modified' })
  hcmLastModified: Date;

  @VersionColumn()
  version: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  get effectiveBalance(): number {
    return Number(this.balance) - Number(this.pendingDeduction);
  }
}
