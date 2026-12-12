require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) throw new Error("Не задан DATABASE_URL");
if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error("Не задан TELEGRAM_BOT_TOKEN");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

const LETTERS = ["А","Б","В","Г","Д","Е","Ж","З","И","К"];
const FLEET = [4,3,3,2,2,2,1,1,1,1];
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public")));

function verifyTelegramInitData(initData) {
  if (typeof initData !== "string" || !initData || initData.length > 8192) {
    throw new Error("Открой игру через Telegram");
  }

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");

  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
    throw new Error("Некорректная подпись Telegram");
  }

  const entries = [];
  for (const [key, value] of params.entries()) {
    if (key !== "hash") entries.push([key, value]);
  }

  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest();

  const suppliedHash = Buffer.from(receivedHash, "hex");

  if (
    suppliedHash.length !== calculatedHash.length ||
    !crypto.timingSafeEqual(suppliedHash, calculatedHash)
  ) {
    throw new Error("Подпись Telegram не прошла проверку");
  }

  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);

  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 86400) {
    throw new Error("Сессия Telegram устарела. Закрой и снова открой игру.");
  }

  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    throw new Error("Не удалось прочитать профиль Telegram");
  }

  if (!user || !user.id) throw new Error("Telegram не передал пользователя");

  return {
    id: String(user.id),
    name: String(
      [user.first_name, user.last_name].filter(Boolean).join(" ") ||
      user.username ||
      "Игрок"
    ).slice(0, 30),
    username: user.username || null
  };
}

app.use("/api", (req, res, next) => {
  if (req.path === "/health") return next();

  try {
    const initData = req.headers["x-telegram-init-data"];
    req.telegramUser = verifyTelegramInitData(initData);
    next();
  } catch (error) {
    res.status(401).json({ error: error.message || "Нет авторизации Telegram" });
  }
});

function makeFleet() {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const board = Array.from({ length: 10 }, () => Array(10).fill(""));
    const ships = [];
    let ok = true;

    for (const length of FLEET) {
      let placed = false;

      for (let tries = 0; tries < 500; tries++) {
        const horizontal = Math.random() < 0.5;
        const r = Math.floor(Math.random() * 10);
        const c = Math.floor(Math.random() * 10);
        const cells = [];

        for (let i = 0; i < length; i++) {
          const y = r + (horizontal ? 0 : i);
          const x = c + (horizontal ? i : 0);
          if (y > 9 || x > 9 || board[y][x]) break;
          cells.push([y, x]);
        }

        if (cells.length !== length) continue;

        let touches = false;
        for (const [y, x] of cells) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const yy = y + dy;
              const xx = x + dx;
              if (yy >= 0 && yy < 10 && xx >= 0 && xx < 10 && board[yy][xx]) {
                touches = true;
              }
            }
          }
        }

        if (touches) continue;

        cells.forEach(([y, x]) => board[y][x] = "S");
        ships.push({ cells, hits: [] });
        placed = true;
        break;
      }

      if (!placed) {
        ok = false;
        break;
      }
    }

    if (ok) return { board, ships, shots: [] };
  }

  throw new Error("Не удалось расставить флот");
}

function publicState(game, id) {
  const own = game.players[id];
  const enemyId = Object.keys(game.players).find(x => x !== id);
  const enemy = enemyId ? game.players[enemyId] : null;

  return {
    id: game.id,
    status: game.status,
    players: Object.values(game.players).map(p => p.name),
    you: own.name,
    yourTurn: game.turn === id,
    winner: game.winner || null,
    ownBoard: own.board.map((row, y) => row.map((cell, x) => {
      const shot = own.shots.some(s => s[0] === y && s[1] === x);
      return shot
        ? (cell === "S" ? "hit" : "miss")
        : (cell === "S" ? "ship" : "empty");
    })),
    enemyBoard: enemy ? Array.from({ length: 10 }, (_, y) =>
      Array.from({ length: 10 }, (_, x) => {
        const shot = enemy.shots.some(s => s[0] === y && s[1] === x);
        if (!shot) return "hidden";
        return enemy.board[y][x] === "S" ? "hit" : "miss";
      })
    ) : null,
    lastShot: game.lastShot || null
  };
}

async function getGame(id, client = pool, lock = false) {
  const result = await client.query(
    `SELECT state FROM sea_battle_games WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [id]
  );
  return result.rows[0]?.state || null;
}

async function saveGame(client, game) {
  await client.query(
    `UPDATE sea_battle_games
     SET state = $2::jsonb, updated_at = NOW()
     WHERE id = $1`,
    [game.id, JSON.stringify(game)]
  );
}

app.get("/api/me", (req, res) => {
  res.json({ id: req.telegramUser.id, name: req.telegramUser.name });
});

app.post("/api/create", async (req, res) => {
  const user = req.telegramUser;
  const gameId = crypto.randomBytes(4).toString("hex").toUpperCase();
  const game = {
    id: gameId,
    status: "waiting",
    turn: user.id,
    winner: null,
    lastShot: null,
    players: {
      [user.id]: {
        name: user.name,
        ...makeFleet()
      }
    }
  };

  await pool.query(
    `INSERT INTO sea_battle_games (id, state) VALUES ($1, $2::jsonb)`,
    [gameId, JSON.stringify(game)]
  );

  res.json({ id: gameId });
});

app.post("/api/join", async (req, res) => {
  const user = req.telegramUser;
  const gameId = String(req.body.id || "").toUpperCase();

  if (!/^[A-F0-9]{8}$/.test(gameId)) {
    return res.status(400).json({ error: "Неверный код партии" });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const game = await getGame(gameId, client, true);

    if (!game) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Партия не найдена" });
    }

    if (game.players[user.id]) {
      await client.query("ROLLBACK");
      return res.json({ ok: true, alreadyJoined: true });
    }

    if (game.status !== "waiting") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Партия уже началась" });
    }

    if (Object.keys(game.players).length >= 2) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "В партии уже два игрока" });
    }

    game.players[user.id] = {
      name: user.name,
      ...makeFleet()
    };
    game.status = "playing";

    await saveGame(client, game);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

app.get("/api/state/:id", async (req, res) => {
  const id = String(req.params.id || "").toUpperCase();

  if (!/^[A-F0-9]{8}$/.test(id)) {
    return res.status(400).json({ error: "Неверный номер партии" });
  }

  const game = await getGame(id);

  if (!game || !game.players[req.telegramUser.id]) {
    return res.status(404).json({ error: "Партия не найдена или ты ещё не подключился" });
  }

  res.json(publicState(game, req.telegramUser.id));
});

app.post("/api/shot", async (req, res) => {
  const userId = req.telegramUser.id;
  const gameId = String(req.body.id || "").toUpperCase();
  const y = Number(req.body.y);
  const x = Number(req.body.x);

  if (!/^[A-F0-9]{8}$/.test(gameId) ||
      !Number.isInteger(y) || !Number.isInteger(x) ||
      y < 0 || y > 9 || x < 0 || x > 9) {
    return res.status(400).json({ error: "Неверная координата или номер партии" });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const game = await getGame(gameId, client, true);

    if (!game || game.status !== "playing" || !game.players[userId]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Партия не найдена или ещё не началась" });
    }

    if (game.turn !== userId) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Сейчас ход соперника" });
    }

    const enemyId = Object.keys(game.players).find(x => x !== userId);
    const enemy = game.players[enemyId];

    if (enemy.shots.some(s => s[0] === y && s[1] === x)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "В эту клетку уже стреляли" });
    }

    enemy.shots.push([y, x]);
    const hit = enemy.board[y][x] === "S";
    const ship = enemy.ships.find(s => s.cells.some(c => c[0] === y && c[1] === x));

    if (hit) ship.hits.push([y, x]);

    const sunk = hit && ship.hits.length === ship.cells.length;
    const allSunk = enemy.ships.every(s => s.hits.length === s.cells.length);

    game.lastShot = {
      by: game.players[userId].name,
      x: LETTERS[x],
      y: y + 1,
      result: allSunk ? "Победа" : sunk ? "Корабль потоплен" : hit ? "Попадание" : "Мимо"
    };

    if (allSunk) {
      game.status = "finished";
      game.winner = game.players[userId].name;
    } else if (!hit) {
      game.turn = enemyId;
    }

    await saveGame(client, game);
    await client.query("COMMIT");
    res.json({ ok: true, result: game.lastShot.result });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

app.get("/health", async (_, res) => {
  await pool.query("SELECT 1");
  res.send("Dragon Sea Battle: OK • PostgreSQL: OK");
});

app.use((err, req, res, next) => {
  console.error("ОШИБКА API:", err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

const port = process.env.PORT || 3000;

pool.query("SELECT 1")
  .then(() => {
    app.listen(port, "0.0.0.0", () => {
      console.log("Dragon Sea Battle listening on " + port);
      console.log("PostgreSQL: connected");
      console.log("Telegram authentication: enabled");
    });
  })
  .catch(error => {
    console.error("Не удалось подключиться к PostgreSQL:", error.message);
    process.exit(1);
  });
