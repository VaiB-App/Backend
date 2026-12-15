import { TryCatch } from "../middlewares/error.js"
import { ErrorHandler } from "../utils/utility.js"
import { Chat } from "../models/Chat.js"
import { CallLog } from "../models/callLog.js"

const getCallLogs = TryCatch(async (req, res, next) => {
  const chatId = req.params.id
  if (!/^[a-f\d]{24}$/i.test(chatId)) {
    return next(new ErrorHandler("Invalid chat ID", 400))
  }
  const chat = await Chat.findOne({ _id: chatId, members: req.user }).select("_id")
  if (!chat) return next(new ErrorHandler("Chat not found or access denied", 403))

  const callLogs = await CallLog.find({ chat: chatId })
    .sort({ startedAt: -1 })
    .limit(100)
    .populate("caller", "name avatar")
    .populate("receiver", "name avatar")
    .lean()

  return res.status(200).json({ success: true, callLogs: callLogs.reverse() })
})

export { getCallLogs }
