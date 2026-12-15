import mongoose from "mongoose"

const callLogSchema = new mongoose.Schema({
  chat: { type: mongoose.Schema.Types.ObjectId, ref: "Chat", required: true, index: true },
  caller: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  receiver: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  type: { type: String, enum: ["voice", "video"], required: true },
  status: { type: String, enum: ["missed", "declined", "completed", "failed"], required: true },
  durationSeconds: { type: Number, default: 0, min: 0 },
  startedAt: { type: Date, required: true },
  endedAt: { type: Date, required: true },
}, { timestamps: true })

callLogSchema.index({ chat: 1, createdAt: -1 })

export const CallLog = mongoose.models.CallLog || mongoose.model("CallLog", callLogSchema)
