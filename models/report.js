import mongoose, { Schema, model } from "mongoose"

const schema = new Schema({
  reporter: { type: Schema.Types.ObjectId, ref: "User", required: true },
  reportedUser: { type: Schema.Types.ObjectId, ref: "User", required: true },
  reason: { type: String, required: true, maxlength: 1000 },
  chat: { type: Schema.Types.ObjectId, ref: "Chat", default: null },
}, { timestamps: true })

schema.index({ reporter: 1, reportedUser: 1 }, { unique: true })

export const Report = mongoose.models.Report || model("Report", schema)
