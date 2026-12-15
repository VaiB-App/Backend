import { compare } from "bcrypt";
import { NEW_REQUEST, REFETCH_CHATS } from "../constants/events.js";
import { getOtherMember } from "../lib/helper.js";
import { TryCatch } from "../middlewares/error.js";

import { Request } from "../models/request.js";



import { User } from '../models/user.js';
import { Chat } from '../models/Chat.js';
import { Report } from '../models/report.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';





import {
  cookieOptions,
  emitEvent,
  sendToken,
  uploadFilesToCloudinary,
  deletFilesFromCloudinary,
} from "../utils/features.js";
import { ErrorHandler } from "../utils/utility.js";
import { userSocketIDSets } from "../lib/socketState.js";

// Create a new user and save it to the database and save token in cookie
const newUser = TryCatch(async (req, res, next) => {
  const { name, username, password, bio } = req.body;

  const file = req.file;

  if (!file) return next(new ErrorHandler("Please Upload Avatar"));

  const result = await uploadFilesToCloudinary([file]);

  const avatar = {
    public_id: result[0].public_id,
    url: result[0].url,
  };

  const user = await User.create({
    name,
    bio,
    username,
    password,
    avatar,
  });

  sendToken(res, user, 201, "User created");
});

// Login user and save token in cookie
const login = TryCatch(async (req, res, next) => {
  const { username, password } = req.body;

  const user = await User.findOne({ username }).select("+password");

  if (!user) return next(new ErrorHandler("Invalid Username or Password", 404));

  const isMatch = await compare(password, user.password);

  if (!isMatch)
    return next(new ErrorHandler("Invalid Username or Password", 404));

  if (user.bannedUntil && user.bannedUntil > new Date()) {
    return res.status(403).json({
      success: false,
      message: `This account is suspended until ${user.bannedUntil.toLocaleString()}.`,
      bannedUntil: user.bannedUntil,
    });
  }

  sendToken(res, user, 200, `Welcome Back, ${user.name}`);
});

export const submitUserReport = TryCatch(async (req, res, next) => {
  const reporterId = req.user.toString()
  const { userId, username, reason, chatId } = req.body || {}
  const reportReason = String(reason || "").trim()
  if (!reportReason) return next(new ErrorHandler("Please explain why you are reporting this user", 400))
  if (reportReason.length > 1000) return next(new ErrorHandler("Report details must be 1000 characters or fewer", 400))

  const target = userId
    ? await User.findById(userId).select("name username reportCount bannedUntil")
    : await User.findOne({ username: String(username || "").trim() }).select("name username reportCount bannedUntil")
  if (!target) return next(new ErrorHandler("User not found", 404))
  if (target._id.toString() === reporterId) return next(new ErrorHandler("You cannot report your own account", 400))

  if (chatId) {
    const chat = await Chat.findOne({ _id: chatId, members: { $all: [reporterId, target._id] } }).select("_id")
    if (!chat) return next(new ErrorHandler("You can only report a user who is part of this chat", 403))
  }

  try {
    await Report.create({ reporter: reporterId, reportedUser: target._id, reason: reportReason, chat: chatId || null })
  } catch (error) {
    if (error?.code === 11000) return next(new ErrorHandler("You have already reported this user", 409))
    throw error
  }

  const reportedUser = await User.findByIdAndUpdate(target._id, { $inc: { reportCount: 1 } }, { new: true }).select("name username reportCount bannedUntil")
  const now = new Date()
  let newlyBanned = false
  if (reportedUser.reportCount > 5 && (!reportedUser.bannedUntil || reportedUser.bannedUntil <= now)) {
    const bannedUntil = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
    const banResult = await User.updateOne(
      { _id: target._id, $or: [{ bannedUntil: null }, { bannedUntil: { $lte: now } }] },
      { $set: { bannedUntil } },
    )
    newlyBanned = banResult.modifiedCount > 0
    if (newlyBanned) reportedUser.bannedUntil = bannedUntil
  }

  if (newlyBanned) {
    const io = req.app.get("io")
    for (const connectedSocket of io.sockets.sockets.values()) {
      if (connectedSocket.user?._id?.toString() !== target._id.toString()) continue
      connectedSocket.emit("account:banned", { bannedUntil: reportedUser.bannedUntil })
      setTimeout(() => connectedSocket.disconnect(true), 50)
    }
  }

  return res.status(201).json({
    success: true,
    message: newlyBanned
      ? `${target.name} has reached the report limit and is suspended for one week.`
      : "Your report was submitted for review.",
    reportCount: reportedUser.reportCount,
    bannedUntil: reportedUser.bannedUntil || null,
    newlyBanned,
  })
})

const getMyProfile = TryCatch(async (req, res, next) => {
  const user = await User.findById(req.user);

  if (!user) return next(new ErrorHandler("User not found", 404));

  res.status(200).json({
    success: true,
    user,
  });
});

const updateMyProfile = TryCatch(async (req, res, next) => {
  const user = await User.findById(req.user);
  if (!user) return next(new ErrorHandler("User not found", 404));

  const username = req.body.username?.trim();
  if (!username) return next(new ErrorHandler("Username is required", 400));
  if (username.length < 3 || username.length > 30) {
    return next(new ErrorHandler("Username must be between 3 and 30 characters", 400));
  }
  const existingUser = await User.findOne({ username, _id: { $ne: user._id } }).select("_id");
  if (existingUser) return next(new ErrorHandler("That username is already taken", 409));

  let newAvatar;
  const previousAvatarId = user.avatar?.public_id;
  if (req.file) {
    const [uploadedAvatar] = await uploadFilesToCloudinary([req.file]);
    newAvatar = uploadedAvatar;
  }

  user.username = username;
  user.bio = String(req.body.bio || "").trim().slice(0, 300);
  if (newAvatar) user.avatar = newAvatar;
  await user.save();

  if (newAvatar && previousAvatarId && previousAvatarId !== newAvatar.public_id) {
    try { await deletFilesFromCloudinary([previousAvatarId]); } catch (error) { console.error("Could not delete previous profile image", error); }
  }

  return res.status(200).json({ success: true, user, message: "Profile updated" });
});

const logout = TryCatch(async (req, res) => {
  return res
    .status(200)
    .cookie("chattu-token", "", { ...cookieOptions, maxAge: 0 })
    .json({
      success: true,
      message: "Logged out successfully",
    });
});

const searchUser = TryCatch(async (req, res) => {
  const name = String(req.query.name || "").trim();
  if (!name) return res.status(200).json({ success: true, users: [] });
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Finding All my chats
  const myChats = await Chat.find({ groupChat: false, members: req.user });

  //  extracting All Users from my chats means friends or people I have chatted with
  const allUsersFromMyChats = myChats.flatMap((chat) => chat.members);

  // Finding all users except me and my friends
  const allUsersExceptMeAndFriends = await User.find({
    _id: { $nin: [...allUsersFromMyChats, req.user] },
    name: { $regex: escapedName, $options: "i" },
  });

  // Modifying the response
  const users = allUsersExceptMeAndFriends.map(({ _id, name, avatar }) => ({
    _id,
    name,
    avatar: avatar.url,
  }));

  return res.status(200).json({
    success: true,
    users,
  });
});

const sendFriendRequest = TryCatch(async (req, res, next) => {
  const { userId } = req.body;

  const request = await Request.findOne({
    $or: [
      { sender: req.user, receiver: userId },
      { sender: userId, receiver: req.user },
    ],
  });

  if (request) return next(new ErrorHandler("Request already sent", 400));

  await Request.create({
    sender: req.user,
    receiver: userId,
  });

  emitEvent(req, NEW_REQUEST, [userId]);

  return res.status(200).json({
    success: true,
    message: "Friend Request Sent",
  });
});

const acceptFriendRequest = TryCatch(async (req, res, next) => {
  const { requestId, accept } = req.body;

  const request = await Request.findById(requestId)
    .populate("sender", "name")
    .populate("receiver", "name");

  if (!request) return next(new ErrorHandler("Request not found", 404));

  if (request.receiver._id.toString() !== req.user.toString())
    return next(
      new ErrorHandler("You are not authorized to accept this request", 401)
    );

  if (!accept) {
    await request.deleteOne();

    return res.status(200).json({
      success: true,
      message: "Friend Request Rejected",
    });
  }

  const members = [request.sender._id, request.receiver._id];

  await Promise.all([
    Chat.create({
      members,
      name: `${request.sender.name}-${request.receiver.name}`,
    }),
    request.deleteOne(),
  ]);

  emitEvent(req, REFETCH_CHATS, members);

  return res.status(200).json({
    success: true,
    message: "Friend Request Accepted",
    senderId: request.sender._id,
  });
});

const getMyNotifications = TryCatch(async (req, res) => {
  const requests = await Request.find({ receiver: req.user }).populate(
    "sender",
    "name avatar"
  );

  const allRequests = requests.map(({ _id, sender }) => ({
    _id,
    sender: {
      _id: sender._id,
      name: sender.name,
      avatar: sender.avatar.url,
    },
  }));

  return res.status(200).json({
    success: true,
    allRequests,
  });
});

const getMyFriends = TryCatch(async (req, res) => {
  const chatId = req.query.chatId;

  const chats = await Chat.find({
    members: req.user,
    groupChat: false,
  }).populate("members", "name avatar");

  const friends = chats.map(({ members }) => {
    const otherUser = getOtherMember(members, req.user);

    return {
      _id: otherUser._id,
      name: otherUser.name,
      avatar: otherUser.avatar.url,
    };
  });




  if (chatId) {
    const chat = await Chat.findById(chatId);

    const availableFriends = friends.filter(
      (friend) => !chat.members.includes(friend._id)
    );

    return res.status(200).json({
      success: true,
      friends: availableFriends,
    });
  } else {
    return res.status(200).json({
      success: true,
      friends,
    });
  }
});

// Block a user
export const blockUser = asyncHandler(async (req, res) => {
  try {
    const userIdToBlock = req.params.id;
    const currentUserId = req.user.toString();

    // Check if trying to block self
    if (userIdToBlock === currentUserId) {
      return res.status(400).json({
        success: false,
        message: "You cannot block yourself"
      });
    }

    // Verify users exist
    const userToBlock = await User.findById(userIdToBlock);
    if (!userToBlock) {
      return res.status(404).json({
        success: false,
        message: "User to block not found"
      });
    }

    // Get current user
    const currentUser = await User.findById(currentUserId);
    if (!currentUser) {
      return res.status(404).json({
        success: false,
        message: "Current user not found"
      });
    }

    // Initialize blockedUsers array if it doesn't exist
    if (!currentUser.blockedUsers) {
      currentUser.blockedUsers = [];
    }

    // Check if already blocked
    if (currentUser.blockedUsers.some((blockedId) => blockedId.toString() === userIdToBlock.toString())) {
      return res.status(200).json({
        success: true,
        message: "User is already blocked"
      });
    }

    // Add to blocked users array
    currentUser.blockedUsers.push(userIdToBlock);

    // Remove from friends if they are friends
    if (currentUser.friends) {
      currentUser.friends = currentUser.friends.filter(
        friendId => friendId.toString() !== userIdToBlock.toString()
      );
    }

    await currentUser.save();

    // Update chats - FIXED: Make sure Chat model is properly imported and initialized
    try {
      await Chat.updateMany(
        {
          groupChat: false,
          members: { $all: [currentUserId, userIdToBlock] }
        },
        { $set: { blocked: true, blockedBy: currentUserId } }
      );
    } catch (chatError) {
      console.error("Error updating chats:", chatError);
      // Continue execution even if chat update fails
    }

    return res.status(200).json({
      success: true,
      message: "User blocked successfully"
    });
  } catch (error) {
    console.error("Block user error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal server error"
    });
  }
});

// Unblock a user
export const unblockUser = asyncHandler(async (req, res) => {
  try {
    const userIdToUnblock = req.params.id;
    const currentUserId = req.user.toString();

    // Get current user
    const currentUser = await User.findById(currentUserId);
    if (!currentUser) {
      return res.status(404).json({
        success: false,
        message: "Current user not found"
      });
    }

    if (!/^[a-f\d]{24}$/i.test(userIdToUnblock)) {
      return res.status(400).json({ success: false, message: "Invalid user ID" });
    }

    // Atomic and idempotent: repeated unblock requests still return success.
    await User.updateOne(
      { _id: currentUserId },
      { $pull: { blockedUsers: userIdToUnblock } }
    );

    // Update chats
    try {
      await Chat.updateMany(
        {
          groupChat: false,
          members: { $all: [currentUserId, userIdToUnblock] },
          blockedBy: currentUserId
        },
        { $set: { blocked: false, blockedBy: null } }
      );
    } catch (chatError) {
      console.error("Error updating chats:", chatError);
      // Continue execution even if chat update fails
    }

    const updatedUser = await User.findById(currentUserId).populate("blockedUsers", "name username avatar email");
    const io = req.app.get("io");
    const userSockets = Array.from(userSocketIDSets.get(currentUserId) || []);
    const peerSockets = Array.from(userSocketIDSets.get(userIdToUnblock) || []);
    for (const socketId of userSockets) {
      io?.to(socketId).emit("blocked-users-response", { blockedUsers: updatedUser?.blockedUsers || [] });
    }
    for (const socketId of peerSockets) {
      io?.to(socketId).emit("user-unblocked-by-peer", { userId: currentUserId });
    }
    return res.status(200).json({
      success: true,
      message: "User unblocked successfully",
      blockedUsers: updatedUser?.blockedUsers || [],
      userId: userIdToUnblock,
    });
  } catch (error) {
    console.error("Unblock user error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal server error"
    });
  }
});

// Get blocked users
export const getBlockedUsers = asyncHandler(async (req, res) => {
  try {
    const currentUserId = req.user.toString();

    const currentUser = await User.findById(currentUserId)
      .populate('blockedUsers', 'name username avatar');
    
    if (!currentUser) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      });
    }

    return res.status(200).json({
      success: true,
      blockedUsers: currentUser.blockedUsers || []
    });
  } catch (error) {
    console.error("Get blocked users error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal server error"
    });
  }
});



export {
  
  acceptFriendRequest,
  getMyFriends,
  getMyNotifications,
  getMyProfile,
  login,
  logout,
  newUser,
  searchUser,
  sendFriendRequest,
  updateMyProfile,
};
