const allowedOrigins = [
  "https://frontend-hazel-rho-51.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  process.env.CLIENT_URL?.trim().replace(/\/$/, ""),
].filter(Boolean);

const corsOptions = {
  origin(origin, callback) {
    // Requests without an Origin header (such as curl or server-to-server calls)
    // are not subject to browser CORS checks.
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
  optionsSuccessStatus: 204,
};

const CHATTU_TOKEN = "chattu-token";

export { corsOptions, CHATTU_TOKEN };
