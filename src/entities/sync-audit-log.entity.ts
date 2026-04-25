import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';

export enum SyncEventType {
  REALTIME_PULL = 'REALTIME_PULL',
  BATCH_PUSH = 'BATCH_PUSH',
  DEDUCTION_SUBMIT = 'DEDUCTION_SUBMIT',
  CONFLICT_DETECTED = 'CONFLICT_DETECTED',
  CONFLICT_RESOLVED = 'CONFLICT_RESOLVED',
  BALANCE_REFRESHED = 'BALANCE_REFRESHED',
}

@Entity('sync_audit_logs')
export class SyncAuditLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text', name: 'event_type' })
  eventType: SyncEventType;

  @Column({ name: 'employee_id', nullable: true })
  @Index()
  employeeId: string;

  @Column({ name: 'location_id', nullable: true })
  locationId: string;

  @Column({ name: 'leave_type', nullable: true })
  leaveType: string;

  @Column({ name: 'request_id', nullable: true })
  requestId: string;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true, name: 'before_balance' })
  beforeBalance: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true, name: 'after_balance' })
  afterBalance: number;

  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true, name: 'hcm_balance' })
  hcmBalance: number;

  @Column({ type: 'text', nullable: true })
  metadata: string;

  @Column({ type: 'boolean', default: true })
  success: boolean;

  @Column({ nullable: true, name: 'error_message' })
  errorMessage: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
