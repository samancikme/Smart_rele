require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
const API_KEY = process.env.DEVICE_API_KEY;

if (!MONGODB_URI || !API_KEY) {
  console.error(
    "MONGODB_URI va DEVICE_API_KEY muhit o'zgaruvchilarini kiriting",
  );
  process.exit(1);
}

const RELAY_PINS = { 0: 4, 1: 5, 2: 6, 3: 7, 4: 15 };

const app = express();
app.use(express.json());

// MongoDB sxemalari
const telemetrySchema = new mongoose.Schema(
  {
    node_id: { type: Number, min: 1, max: 5, required: true },
    soil_raw: { type: Number, min: 0, max: 4095, required: true },
    soil_pct: { type: Number, min: 0, max: 100, required: true },
    vbat_mv: { type: Number, min: 0, max: 6000, required: true },
    bat_pct: { type: Number, min: 0, max: 100, required: true },
    low_bat: { type: Boolean, required: true },
    rssi: { type: Number, default: null },
    created_at: { type: Date, default: Date.now, index: true },
  },
  { collection: "telemetry" },
);
telemetrySchema.index({ node_id: 1, created_at: -1 });

const nodeSchema = new mongoose.Schema(
  {
    _id: { type: Number, min: 1, max: 5 },
    node_id: { type: Number, min: 1, max: 5, required: true },
    last_soil_pct: { type: Number, default: null },
    last_vbat_mv: { type: Number, default: null },
    last_seen: { type: Date, default: null },
    status: {
      type: String,
      enum: ["online", "low_bat", "offline"],
      default: "offline",
    },
  },
  { collection: "nodes" },
);

const relayCommandSchema = new mongoose.Schema(
  {
    relay_index: { type: Number, min: 0, max: 4, required: true },
    relay_pin: { type: Number, required: true },
    state: { type: String, enum: ["ON", "OFF"], required: true },
    source: { type: String, enum: ["auto", "apk", "ble"], default: "apk" },
    applied: { type: Boolean, default: false, index: true },
    applied_at: { type: Date, default: null },
    created_at: { type: Date, default: Date.now },
  },
  { collection: "relay_commands" },
);
relayCommandSchema.index({ applied: 1, created_at: 1 });

const Telemetry = mongoose.model("Telemetry", telemetrySchema);
const NodeState = mongoose.model("NodeState", nodeSchema);
const RelayCommand = mongoose.model("RelayCommand", relayCommandSchema);

function requireApiKey(req, res, next) {
  const key = req.header("x-api-key");
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.get("/health", async (req, res) => {
  try {
    await mongoose.connection.db.admin().ping();
    res.json({ ok: true, db: "connected" });
  } catch (err) {
    res.status(503).json({ ok: false, db: "error", detail: err.message });
  }
});

app.post("/api/telemetry", requireApiKey, async (req, res) => {
  try {
    const { node_id, soil_raw, soil_pct, vbat_mv, rssi = null } = req.body;
    if (
      ![1, 2, 3, 4, 5].includes(Number(node_id)) ||
      typeof soil_raw !== "number" ||
      typeof soil_pct !== "number" ||
      typeof vbat_mv !== "number"
    ) {
      return res.status(400).json({ error: "Noto'g'ri ma'lumot formati" });
    }

    const now = new Date();
    const low_bat = vbat_mv <= 3300;
    const bat_pct = Math.max(
      0,
      Math.min(100, Math.floor(((vbat_mv - 3300) * 100) / 900)),
    );

    await Telemetry.create({
      node_id,
      soil_raw,
      soil_pct,
      vbat_mv,
      bat_pct,
      low_bat,
      rssi,
      created_at: now,
    });

    await NodeState.updateOne(
      { _id: node_id },
      {
        $set: {
          node_id,
          last_soil_pct: soil_pct,
          last_vbat_mv: vbat_mv,
          last_seen: now,
          status: low_bat ? "low_bat" : "online",
        },
      },
      { upsert: true },
    );

    res.json({ ok: true, low_bat });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/nodes", requireApiKey, async (req, res) => {
  try {
    const nodes = await NodeState.find({}, { __v: 0 })
      .sort({ node_id: 1 })
      .lean();
    res.json(nodes);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/commands", requireApiKey, async (req, res) => {
  try {
    const { relay_index, state, source = "apk" } = req.body;
    if (!(relay_index in RELAY_PINS) || !["ON", "OFF"].includes(state)) {
      return res.status(400).json({ error: "Noto'g'ri rele buyrug'i" });
    }

    const cmd = await RelayCommand.create({
      relay_index,
      relay_pin: RELAY_PINS[relay_index],
      state,
      source,
      applied: false,
    });

    res.json({ ok: true, id: cmd._id, relay_pin: cmd.relay_pin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/commands/next", requireApiKey, async (req, res) => {
  try {
    const cmd = await RelayCommand.findOneAndUpdate(
      { applied: false },
      { $set: { applied: true, applied_at: new Date() } },
      { sort: { created_at: 1 }, returnDocument: "after" },
    ).lean();

    res.json({ command: cmd || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function start() {
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });

  for (let id = 1; id <= 5; id++) {
    await NodeState.updateOne(
      { _id: id },
      {
        $setOnInsert: {
          node_id: id,
          last_soil_pct: null,
          last_vbat_mv: null,
          last_seen: null,
          status: "offline",
        },
      },
      { upsert: true },
    );
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server ${PORT} portda ishlayapti`);
  });
}

start().catch((err) => {
  console.error("Start xatosi:", err);
  process.exit(1);
});
