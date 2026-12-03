import mongoose from 'mongoose';

const { Schema } = mongoose;

const userSchema = new Schema(
  {
    username: { type: String, required: true, trim: true },
    email: { type: String, select: false },
    telegramId: { type: String, sparse: true, unique: true },
    role: { type: String, enum: ['PLAYER', 'ADMIN', 'SUPER_ADMIN'], default: 'PLAYER' },
    status: { type: String, enum: ['ACTIVE', 'SUSPENDED'], default: 'ACTIVE' },
    walletBalance: { type: Number, required: true, min: 0 },
    stats: {
      gamesPlayed: { type: Number, default: 0 },
      wins: { type: Number, default: 0 },
      totalPrize: { type: Number, default: 0 },
    },
    tournamentPoints: { type: Number, default: 0 },
    tournamentWins: { type: Number, default: 0 },
  },
  { timestamps: true },
);

const roomSchema = new Schema(
  {
    stake: { type: Number, required: true, unique: true, enum: [10, 20, 50, 100, 500, 1000] },
    status: { type: String, enum: ['WAITING', 'COUNTDOWN', 'PLAYING', 'ENDED'], default: 'WAITING' },
    countdownSeconds: { type: Number, default: 0 },
    countdownEndsAt: Date,
    prizePool: { type: Number, default: 0 },
    roundNumber: { type: Number, default: 1 },
    takenCards: [{ cardNumber: Number, userId: { type: Schema.Types.ObjectId, ref: 'User' } }],
    calledNumbers: [Number],
    currentNumber: Number,
    winners: [{
      userId: { type: Schema.Types.ObjectId, ref: 'User' },
      username: String,
      cardNumber: Number,
      payout: Number,
    }],
    startedAt: Date,
    endedAt: Date,
    lastCallAt: Date,
  },
  { timestamps: true },
);

const gameEntrySchema = new Schema(
  {
    roomId: { type: Schema.Types.ObjectId, ref: 'Room', required: true },
    roundNumber: { type: Number, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    username: { type: String, required: true },
    cardNumbers: { type: [Number], required: true },
    boardsData: { type: [Schema.Types.Mixed], required: true },
    markedCells: {
      type: [{
        cardNumber: Number,
        numbers: { type: [Number], default: [] },
      }],
      default: [],
    },
    bingoClaims: { type: [Number], default: [] },
    status: { type: String, enum: ['ACTIVE', 'DISQUALIFIED', 'WON'], default: 'ACTIVE' },
    payout: { type: Number, default: 0 },
    idempotencyKey: { type: String, required: true },
  },
  { timestamps: true },
);
gameEntrySchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
gameEntrySchema.index({ roomId: 1, roundNumber: 1, userId: 1 });

const transactionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    roomId: { type: Schema.Types.ObjectId, ref: 'Room' },
    roundNumber: Number,
    type: { type: String, enum: ['STAKE', 'PAYOUT', 'DEPOSIT', 'WITHDRAWAL', 'REFUND'], required: true },
    amount: { type: Number, required: true },
    idempotencyKey: { type: String, sparse: true, unique: true },
    paymentRequestId: { type: Schema.Types.ObjectId, ref: 'PaymentRequest' },
    description: { type: String, required: true },
  },
  { timestamps: true },
);

const paymentRequestSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['DEPOSIT', 'WITHDRAWAL'], required: true },
    amount: { type: Number, required: true, min: 0.01 },
    idempotencyKey: { type: String, required: true },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'PENDING' },
    providerReference: { type: String, trim: true, maxlength: 120 },
    payoutDestination: { type: String, trim: true, maxlength: 200 },
    settlementReference: { type: String, trim: true, maxlength: 120 },
    reviewNote: { type: String, trim: true, maxlength: 500 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
  },
  { timestamps: true },
);
paymentRequestSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
paymentRequestSchema.index({ status: 1, type: 1, createdAt: -1 });
paymentRequestSchema.index({ userId: 1, createdAt: -1 });

const adminAlertSchema = new Schema(
  {
    category: { type: String, required: true, trim: true, maxlength: 80 },
    severity: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], default: 'MEDIUM' },
    message: { type: String, required: true, trim: true, maxlength: 500 },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: ['OPEN', 'REVIEWED', 'RESOLVED'], default: 'OPEN' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
  },
  { timestamps: true },
);
adminAlertSchema.index({ status: 1, createdAt: -1 });

const adminAuditLogSchema = new Schema(
  {
    actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    action: { type: String, required: true, trim: true, maxlength: 100 },
    targetType: { type: String, required: true, trim: true, maxlength: 50 },
    targetId: { type: String, required: true, maxlength: 100 },
    details: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);
adminAuditLogSchema.index({ createdAt: -1 });

const adminSettingsSchema = new Schema({
  _id: { type: String, default: 'global' },
  winRateAlertThreshold: { type: Number, default: 0.8, min: 0.1, max: 1 },
  minimumGamesForWinRateAlert: { type: Number, default: 20, min: 1, max: 10000 },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

const leaderboardSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    username: { type: String, required: true },
    period: { type: String, enum: ['DAILY', 'WEEKLY', 'LAST_WEEK'], required: true },
    periodKey: { type: String, required: true },
    points: { type: Number, default: 0 },
    wins: { type: Number, default: 0 },
    prize: { type: Number, default: 0 },
  },
  { timestamps: true },
);
leaderboardSchema.index({ userId: 1, period: 1, periodKey: 1 }, { unique: true });

export const User = mongoose.model('User', userSchema);
export const Room = mongoose.model('Room', roomSchema);
export const GameEntry = mongoose.model('GameEntry', gameEntrySchema);
export const Transaction = mongoose.model('Transaction', transactionSchema);
export const Leaderboard = mongoose.model('Leaderboard', leaderboardSchema);
export const PaymentRequest = mongoose.model('PaymentRequest', paymentRequestSchema);
export const AdminAlert = mongoose.model('AdminAlert', adminAlertSchema);
export const AdminAuditLog = mongoose.model('AdminAuditLog', adminAuditLogSchema);
export const AdminSettings = mongoose.model('AdminSettings', adminSettingsSchema);
