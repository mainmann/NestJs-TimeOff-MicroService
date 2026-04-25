import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  ManyToOne,
  JoinColumn,
} from 'typeorm';

export enum TimeOffStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
  HCM_SUBMITTED = 'HCM_SUBMITTED',
  HCM_FAILED = 'HCM_FAILED',
}

@Entity('time_off_requests')
export class TimeOffRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'employee_id' })
  @Index()
  employeeId: string;

  @Column({ name: 'location_id' })
  locationId: string;

  @Column({ name: 'leave_type' })
  leaveType: string;

  @Column({ name: 'start_date' })
  startDate: string;

  @Column({ name: 'end_date' })
  endDate: string;

  @Column({ type: 'decimal', precision: 10, scale: 2 })
  days: number;

  @Column({ type: 'text', default: TimeOffStatus.PENDING })
  status: TimeOffStatus;

  @Column({ nullable: true, name: 'manager_id' })
  managerId: string;

  @Column({ nullable: true, name: 'rejection_reason' })
  rejectionReason: string;

  @Column({ nullable: true, name: 'hcm_reference_id' })
  hcmReferenceId: string;

  @Column({ nullable: true, name: 'hcm_error' })
  hcmError: string;

  @Column({ nullable: true, type: 'datetime', name: 'approved_at' })
  approvedAt: Date;

  @Column({ nullable: true, type: 'datetime', name: 'hcm_submitted_at' })
  hcmSubmittedAt: Date;

  @Column({ nullable: true, type: 'int', name: 'hcm_retry_count', default: 0 })
  hcmRetryCount: number;

  @Column({ nullable: true })
  notes: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
