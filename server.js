const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const http = require('http');
require('dotenv').config();
const { assignTerritoryIfNeeded } = require('./territory');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'kingdoms-secret-key-2024';

// ============ БАЗА ДАННЫХ ============
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});
async function recomputeStorageLimit(cityId) {
  const res = await pool.query(`
    SELECT
      COALESCE(SUM(CASE b.level
        WHEN 1 THEN 20000 WHEN 2 THEN 40000 WHEN 3 THEN 60000
        WHEN 4 THEN 80000 WHEN 5 THEN 120000 WHEN 6 THEN 200000
        WHEN 7 THEN 300000 ELSE 20000 END)
        FILTER (WHERE b.type = 'warehouse' AND b.build_ends_at IS NULL), 0) AS wh_sum,
      COUNT(*) FILTER (WHERE b.type = 'warehouse' AND b.build_ends_at IS NULL) AS wh_cnt,
      COALESCE(MAX(CASE WHEN b.type = 'townhall' THEN b.level END), 1) AS th_lvl
    FROM buildings b WHERE b.city_id = $1
  `, [cityId]);
  const row = res.rows[0];
  const whCnt = Number(row.wh_cnt);
  const whSum = Number(row.wh_sum);
  const thLvl = Number(row.th_lvl) || 1;
  const newLimit = whCnt > 0 ? whSum : (10000 + (thLvl - 1) * 2000);
  await pool.query('UPDATE cities SET storage_limit = $1 WHERE id = $2', [newLimit, cityId]);
}

async function recomputeMaxPopulation(cityId) {
  await pool.query(`
    WITH th AS (
      SELECT CASE COALESCE(MAX(level), 1)
  WHEN 1 THEN 300
  WHEN 2 THEN 500
  WHEN 3 THEN 800
  WHEN 4 THEN 1200
  WHEN 5 THEN 1600
  ELSE 1600
END AS th_pop
      FROM buildings WHERE city_id = $1 AND type = 'townhall'
    ),
        hs AS (
      SELECT COALESCE(SUM(50 * level + 50), 0) AS hs_pop
      FROM buildings WHERE city_id = $1 AND type = 'house' AND build_ends_at IS NULL
    )
    UPDATE cities SET max_population = GREATEST((SELECT th_pop FROM th) + (SELECT hs_pop FROM hs), 300)
    WHERE id = $1
  `, [cityId]);
}

// ============ БОНУСЫ РАС ============
const RACE_BONUSES = {
  human:     { gold: 1.2 },
  dwarf:     { wood: 1.2 },
  barbarian: { stone: 1.2 },
  orc:       { steel: 1.2 },
};

// ============ ПРАВИЛА ТРЕНИРОВКИ ЮНИТОВ ============
const TRAIN_RULES = {
  warrior: {
    gold: 15,
    wood: 15,
    food: 20,
    population: 25,
    needed: 0,
    baseTime: 1800,
    levelTimes: [1800, 1620, 1440, 1260, 1080, 900, 720],
  },
  reflector: {
    gold: 50,
    food: 50,
    population: 50,
    needed: 0,
    baseTime: 14400,
    levelTimes: [14400, 10800, 7200, 3600, 1800, 900, 450],
  },
  seer: {
    gold: 10,
    food: 10,
    population: 20,
    needed: 0,
    baseTime: 500,
    levelTimes: [500, 300, 180, 50, 15, 10, 5],
  },
  servants: {
    gold: 10,
    wood: 8,
    food: 1,
    population: 4,
    needed: 0,
    baseTime: 1200,
    levelTimes: [1200, 1080, 960, 840, 720, 600, 480],
  },
  merchant: {
    gold: 1000,
    population: 100,
    needed: 100,
    baseTime: 3600,
    levelTimes: [3600, 2400, 1500, 900, 600, 300, 120],
  },
  scout: {
    gold: 50,
    population: 5,
    needed: 0,
    baseTime: 420,
    levelTimes: [420, 360, 300, 240, 180, 120, 60],
  },
  watchman: {
    gold: 300,
    population: 20,
    needed: 0,
    baseTime: 10800,
    levelTimes: [10800, 9000, 7200, 5400, 3600, 3000, 2400],
  },
  builder: {
    gold: 1000,
    wood: 1000,
    stone: 1000,
    population: 200,
    needed: 0,
    baseTime: 259200,
    levelTimes: [259200],
  },
  monk: {
    gold: 48,
    food: 360,
    steel: 56,
    population: 16,
    needed: 0,
    baseTime: 27000,
    levelTimes: [27000, 24600, 22200, 19800, 17400, 15000, 12600],
  },
  archer: {
    gold: 28,
    food: 20,
    steel: 28,
    population: 12,
    needed: 0,
    baseTime: 10800,
    levelTimes: [10800, 9600, 8400, 7200, 6000, 4800, 3600],
  },
  sky: {
    gold: 32,
    food: 32,
    steel: 8,
    population: 32,
    needed: 0,
    baseTime: 7200,
    levelTimes: [7200, 6300, 5400, 4500, 3600, 2700, 2100],
  },
  cavalry: {
    gold: 28,
    food: 36,
    steel: 2,
    population: 28,
    needed: 0,
    baseTime: 3600,
    levelTimes: [3600, 3240, 2880, 2520, 2160, 1800, 1440],
  },
  researcher: {
    gold: 10,
    food: 250,
    population: 50,
    needed: 0,
    baseTime: 5400,
    levelTimes: [5400, 4800, 4200, 3600, 3000, 2400, 1800],
  },
};

// ============ ЦЕНЫ ЗДАНИЙ ============
const BUILDING_COSTS = {
  townhall:  { wood: 100, stone: 80, gold: 50 },
  sawmill:   { gold: 500 },
  quarry:    { wood: 600 },
  farm:      { wood: 2000, stone: 1000 },
  goldmine:  { wood: 300, stone: 50 },
  steelmine: { gold: 150, wood: 1500, stone: 1500 },
  barracks:  { wood: 120, stone: 100, gold: 80 },
  warehouse: { gold: 1000, wood: 2000, stone: 1000, steel: 100 },
  alchemist: { wood: 100, stone: 300 },
  market:    { gold: 200, wood: 200, stone: 200 },
  tower:     { gold: 2000, wood: 8000, stone: 3000, steel: 200 },
  spy:       { wood: 90, stone: 60, gold: 120 },

  house:     { wood: 500 },
  diplomacy: { gold: 5000 },
  temple:    { stone: 800 },
  clan:      { stone: 30000, steel: 5000 },
  vault:     { wood: 100 },
  tavern:    { gold: 10000, wood: 20000, stone: 20000, steel: 3000 },
  dungeon:   { wood: 100000, stone: 50000 },

  servants:             { gold: 500, wood: 1000 },
  sword_academy:        { gold: 500, wood: 3000 },
  cavalry_barracks:     { gold: 5000, wood: 5000, stone: 2500 },
  sky_academy:          { gold: 5000, wood: 10000, stone: 10000 },
  archer_barracks:      { gold: 10000, wood: 15000, stone: 15000 },
  monastery:            { gold: 5000, stone: 20000, steel: 2000 },
  construction_academy: { gold: 2000, wood: 4000, stone: 2000, steel: 250 },
  merchant_school:      { gold: 1000 },
  scout_house:          { gold: 500, stone: 400 },
  watch_yard:           { gold: 2000, stone: 2000 },
  discovery_academy:    { gold: 4000, stone: 1000 },

  vision_sanctuary:     { stone: 400 },
  reflection_chamber:   { stone: 800 },
  fortification:        { gold: 500, wood: 5000, stone: 1000 },
  magic_bastion:        { wood: 20000, stone: 10000, steel: 500 },
};

const BUILDING_RULES = {
  townhall:  { time: 0, builders: 0 },
  sawmill:   { time: 80, builders: 50 },
  quarry:    { time: 80, builders: 50 },
  farm:      { time: 3600, builders: 50, onlySettlement: true },
  goldmine:  { time: 100, builders: 25 },
  steelmine: { time: 3600, builders: 85, onlySettlement: true },
  barracks:  { time: 21600, builders: 200 },
  warehouse: { time: 90, builders: 50 },
  alchemist: { time: 80, builders: 75 },
  market:    { time: 100, builders: 50, maxPerCity: 1 },
  tower:     { time: 21600, builders: 500 },
  spy:       { time: 21600, builders: 200 },

  house:     { time: 80, builders: 50 },
  diplomacy: { time: 3600, builders: 100, maxPerCity: 1 },
  temple:    { time: 3600, builders: 200, maxPerCity: 1 },
  clan:      { time: 21600, builders: 200 },
  vault:     { time: 100, builders: 200, maxPerCity: 1 },
  tavern:    { time: 86400, builders: 2000, maxPerCity: 1 },
  dungeon:   { time: 259200, builders: 2000, maxPerCity: 1 },

  servants:             { time: 21600, builders: 200 },
  sword_academy:        { time: 21600, builders: 200 },
  cavalry_barracks:     { time: 21600, builders: 800 },
  sky_academy:          { time: 21600, builders: 1200 },
  archer_barracks:      { time: 43200, builders: 1400 },
  monastery:            { time: 86400, builders: 2000 },
  construction_academy: { time: 21600, builders: 200, maxPerCity: 1 },
  merchant_school:      { time: 3600, builders: 200 },
  scout_house:          { time: 3600, builders: 200 },
  watch_yard:           { time: 3600, builders: 250 },
  discovery_academy:    { time: 21600, builders: 200, onlySettlement: true },

  vision_sanctuary:     { time: 21600, builders: 200, onlySettlement: true },
  reflection_chamber:   { time: 21600, builders: 200, onlySettlement: true },
  fortification:        { time: 21600, builders: 250 },
  magic_bastion:        { time: 86400, builders: 1000 },
};

// ============ ПРОВЕРКА БАЗЫ ============
async function initDB() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS players (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        email VARCHAR(100) UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(20) DEFAULT 'player',
        race VARCHAR(20),
        crystals INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS cities (
        id SERIAL PRIMARY KEY,
        player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
        name VARCHAR(100) DEFAULT 'Эльдорас',
        level INTEGER DEFAULT 1,
        gold INTEGER DEFAULT 300,
        wood INTEGER DEFAULT 400,
        stone INTEGER DEFAULT 300,
        food INTEGER DEFAULT 300,
        science INTEGER DEFAULT 0,
        population INTEGER DEFAULT 10,
        max_population INTEGER DEFAULT 300,
        storage_limit INTEGER DEFAULT 10000,
        x INTEGER DEFAULT 5,
        y INTEGER DEFAULT 5,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS buildings (
        id SERIAL PRIMARY KEY,
        city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
        type VARCHAR(50) NOT NULL,
        level INTEGER DEFAULT 0,
        grid_x INTEGER DEFAULT NULL,
        grid_y INTEGER DEFAULT NULL
      );
      CREATE TABLE IF NOT EXISTS armies (
        id SERIAL PRIMARY KEY,
        city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
        unit_type VARCHAR(50) NOT NULL,
        count INTEGER DEFAULT 0,
        UNIQUE(city_id, unit_type)
      );
      CREATE TABLE IF NOT EXISTS map_cells (
        id SERIAL PRIMARY KEY,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        type VARCHAR(20) DEFAULT 'empty',
        owner_city_id INTEGER REFERENCES cities(id) ON DELETE SET NULL,
        name VARCHAR(100),
        UNIQUE(x, y)
      );
      CREATE TABLE IF NOT EXISTS event_log (
        id SERIAL PRIMARY KEY,
        player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS training_queue (
        id SERIAL PRIMARY KEY,
        city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
        unit_type VARCHAR(50) NOT NULL,
        count INTEGER DEFAULT 1,
        started_at TIMESTAMP DEFAULT NOW(),
        ends_at TIMESTAMP NOT NULL,
        builders INTEGER DEFAULT 0,
        needed INTEGER DEFAULT 0
      );
    `);

    for (let x = 0; x < 10; x++) {
      for (let y = 0; y < 10; y++) {
        let type = 'empty';
        let name = null;
        if (x === 5 && y === 5) { type = 'city'; name = 'Эльдорас'; }
        else if (Math.random() < 0.12) { type = 'resource'; name = 'Ресурсы'; }
        else if (Math.random() < 0.06) { type = 'enemy'; name = 'Враг'; }
        else if (Math.random() < 0.04) { type = 'neutral'; name = 'Нейтрал'; }
        await pool.query(
          `INSERT INTO map_cells (x, y, type, name) VALUES ($1, $2, $3, $4) ON CONFLICT (x, y) DO NOTHING`,
          [x, y, type, name]
        );
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS territories (
        id SERIAL PRIMARY KEY,
        player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
        world_id INTEGER NOT NULL,
        race TEXT NOT NULL,
        origin_x INTEGER NOT NULL,
        origin_y INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(player_id),
        UNIQUE(world_id, origin_x, origin_y)
      );
      CREATE TABLE IF NOT EXISTS settlements (
        id SERIAL PRIMARY KEY,
        territory_id INTEGER NOT NULL REFERENCES territories(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        food INTEGER DEFAULT 0,
        steel INTEGER DEFAULT 0,
        stone INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS territory_cells (
        id SERIAL PRIMARY KEY,
        territory_id INTEGER NOT NULL REFERENCES territories(id) ON DELETE CASCADE,
        settlement_id INTEGER REFERENCES settlements(id) ON DELETE CASCADE,
        cell_type TEXT NOT NULL,
        cell_number INTEGER NOT NULL,
        local_x INTEGER NOT NULL,
        local_y INTEGER NOT NULL,
        building_id INTEGER REFERENCES buildings(id) ON DELETE SET NULL,
        UNIQUE(territory_id, cell_type, settlement_id, cell_number)
      );

      ALTER TABLE cities ADD COLUMN IF NOT EXISTS steel INTEGER DEFAULT 0;
      ALTER TABLE cities ADD COLUMN IF NOT EXISTS stone INTEGER DEFAULT 0;
      ALTER TABLE cities ADD COLUMN IF NOT EXISTS food  INTEGER DEFAULT 0;
      ALTER TABLE armies ADD COLUMN IF NOT EXISTS shelter_count INTEGER DEFAULT 0;

      ALTER TABLE cities ALTER COLUMN storage_limit SET DEFAULT 10000;
      ALTER TABLE cities ALTER COLUMN max_population SET DEFAULT 300;
      UPDATE cities SET storage_limit = GREATEST(storage_limit, 10000 + (level - 1) * 2000);
      UPDATE cities SET max_population = GREATEST(max_population, CASE level WHEN 1 THEN 300 WHEN 2 THEN 500 WHEN 3 THEN 800 WHEN 4 THEN 1200 WHEN 5 THEN 1600 ELSE 1600 END);

      CREATE INDEX IF NOT EXISTS idx_territories_origin
        ON territories(world_id, origin_x, origin_y);

            ALTER TABLE buildings ADD COLUMN IF NOT EXISTS build_started_at TIMESTAMP DEFAULT NULL;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS build_ends_at TIMESTAMP DEFAULT NULL;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS build_builders INTEGER DEFAULT 0;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS build_needed INTEGER DEFAULT 0;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS upgrade_to_level INTEGER DEFAULT NULL;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS trained_count INTEGER DEFAULT 0;
            ALTER TABLE training_queue ADD COLUMN IF NOT EXISTS building_id INTEGER DEFAULT NULL;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS scientists INTEGER DEFAULT 0;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS resurrect_ends_at TIMESTAMP DEFAULT NULL;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS resurrect_units JSONB DEFAULT NULL;
      ALTER TABLE armies ADD COLUMN IF NOT EXISTS fallen_count INTEGER DEFAULT 0;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS workers INTEGER DEFAULT 0;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS research_active BOOLEAN DEFAULT FALSE;
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS research_speed TEXT DEFAULT 'normal';
      ALTER TABLE buildings ADD COLUMN IF NOT EXISTS research_underground BOOLEAN DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS game_layout (
        id INTEGER PRIMARY KEY,
        data JSONB,
        updated_at TIMESTAMP DEFAULT NOW()
      );

      WITH th AS (
     SELECT c.id AS city_id, CASE COALESCE(MAX(b.level), 1)
  WHEN 1 THEN 300
  WHEN 2 THEN 500
  WHEN 3 THEN 800
  WHEN 4 THEN 1200
  WHEN 5 THEN 1600
  ELSE 1600
END AS th_pop
        FROM cities c
        LEFT JOIN buildings b ON b.city_id = c.id AND b.type = 'townhall'
        GROUP BY c.id
      ),
            hs AS (
        SELECT c.id AS city_id, COALESCE(SUM(50 * b.level + 50), 0) AS hs_pop
        FROM cities c
        LEFT JOIN buildings b ON b.city_id = c.id AND b.type = 'house' AND b.build_ends_at IS NULL
        GROUP BY c.id
      )
      UPDATE cities c
      SET max_population = GREATEST(th.th_pop + hs.hs_pop, 300)
      FROM th JOIN hs ON hs.city_id = th.city_id
      WHERE c.id = th.city_id;
    `);

    await pool.query(`
      UPDATE buildings b
      SET city_id = m.main_id
      FROM (
        SELECT player_id, MIN(id) AS main_id
        FROM cities
        GROUP BY player_id
      ) m
      JOIN cities dup ON dup.player_id = m.player_id AND dup.id <> m.main_id
      WHERE b.city_id = dup.id;

      DELETE FROM cities c
      USING (
        SELECT player_id, MIN(id) AS main_id
        FROM cities
        GROUP BY player_id
      ) m
      WHERE c.player_id = m.player_id AND c.id <> m.main_id;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_cities_player_unique ON cities(player_id);
    `);
    try {
      const allCities = await pool.query('SELECT id FROM cities');
      for (const c of allCities.rows) {
        await recomputeStorageLimit(c.id);
      }
    } catch (e) { console.error('storage migration:', e); }

    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMP DEFAULT NOW())`);
      const m = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'alchemist_scientists_v1'");
      if (m.rows.length === 0) {
        await pool.query("UPDATE buildings SET scientists = 15 * level WHERE type = 'alchemist' AND (scientists IS NULL OR scientists = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('alchemist_scientists_v1')");
      }

      const m2 = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'sawmill_workers_v1'");
      if (m2.rows.length === 0) {
        await pool.query("UPDATE buildings SET workers = 10 * level WHERE type = 'sawmill' AND (workers IS NULL OR workers = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('sawmill_workers_v1')");
      }

      const m3 = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'quarry_workers_v1'");
      if (m3.rows.length === 0) {
        await pool.query("UPDATE buildings SET workers = 10 * level WHERE type = 'quarry' AND (workers IS NULL OR workers = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('quarry_workers_v1')");
      }

      const m4 = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'goldmine_workers_v1'");
      if (m4.rows.length === 0) {
        await pool.query("UPDATE buildings SET workers = 10 * level WHERE type = 'goldmine' AND (workers IS NULL OR workers = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('goldmine_workers_v1')");
      }

      const m5 = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'farm_workers_v1'");
      if (m5.rows.length === 0) {
        await pool.query("UPDATE buildings SET workers = 10 * level WHERE type = 'farm' AND (workers IS NULL OR workers = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('farm_workers_v1')");
      }

      const m6 = await pool.query("SELECT 1 FROM schema_migrations WHERE name = 'steelmine_workers_v1'");
      if (m6.rows.length === 0) {
        await pool.query("UPDATE buildings SET workers = 10 * level WHERE type = 'steelmine' AND (workers IS NULL OR workers = 0)");
        await pool.query("INSERT INTO schema_migrations (name) VALUES ('steelmine_workers_v1')");
      }
    } catch (e) { console.error('migration:', e); }

    console.log('База данных инициализирована');
  } catch (err) {
    console.error('Ошибка инициализации БД:', err);
  }
}

// ============ АУТЕНТИФИКАЦИЯ ============
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Неверный токен' });
    req.user = user;
    next();
  });
}

function isAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Только для админа' });
  next();
}

// ============ РЕГИСТРАЦИЯ ============
app.post('/api/register', async (req, res) => {
  try {
    const { username, password, email, race } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Введите имя и пароль' });
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'Введите корректный email' });

    const existing = await pool.query('SELECT id FROM players WHERE username = $1', [username]);
    if (existing.rows.length > 0) return res.status(400).json({ error: 'Имя уже занято' });

    const existingEmail = await pool.query('SELECT id FROM players WHERE email = $1', [email]);
    if (existingEmail.rows.length > 0) return res.status(400).json({ error: 'Email уже используется' });

    const hash = await bcrypt.hash(password, 10);

    const countRes = await pool.query('SELECT COUNT(*) FROM players');
    const isFirst = parseInt(countRes.rows[0].count) === 0;
    const role = isFirst ? 'admin' : 'player';

    const raceValue = race || null;

    const playerRes = await pool.query(
      'INSERT INTO players (username, email, password_hash, role, race, crystals) VALUES ($1, $2, $3, $4, $5, 0) RETURNING id, username, email, role, race, crystals',
      [username, email, hash, role, raceValue]
    );
    const player = playerRes.rows[0];

    const cityRes = await pool.query(
      `INSERT INTO cities (player_id, name, x, y) VALUES ($1, $2, $3, $4) RETURNING id, name, level, gold, wood, stone, food, science, population, max_population, storage_limit, x, y`,
      [player.id, `Город ${username}`, 5, 5]
    );
    const city = cityRes.rows[0];

    await pool.query(
      'INSERT INTO buildings (city_id, type, level, grid_x, grid_y) VALUES ($1, $2, $3, $4, $5)',
      [city.id, 'townhall', 1, 2, 2]
    );

    for (const unit of ['warrior', 'archer', 'cavalry']) {
      await pool.query('INSERT INTO armies (city_id, unit_type, count) VALUES ($1, $2, 0)', [city.id, unit]);
    }

    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)', [player.id, `Добро пожаловать, ${username}!`]);

    const token = jwt.sign({ id: player.id, username: player.username, role: player.role }, JWT_SECRET);
    res.json({ token, player, city });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка регистрации' });
  }
});

// ============ ВХОД ============
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const playerRes = await pool.query('SELECT * FROM players WHERE username = $1', [username]);
    if (playerRes.rows.length === 0) return res.status(400).json({ error: 'Неверное имя или пароль' });

    const player = playerRes.rows[0];
    const valid = await bcrypt.compare(password, player.password_hash);
    if (!valid) return res.status(400).json({ error: 'Неверное имя или пароль' });

    const cityRes = await pool.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [player.id]);
    const city = cityRes.rows[0];

    const token = jwt.sign({ id: player.id, username: player.username, role: player.role }, JWT_SECRET);
    res.json({ token, player: { id: player.id, username: player.username, email: player.email, role: player.role, race: player.race, crystals: player.crystals }, city });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка входа' });
  }
});

// ============ ВОССТАНОВЛЕНИЕ ПАРОЛЯ (заглушка) ============
app.post('/api/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Введите email' });
    const playerRes = await pool.query('SELECT id, username FROM players WHERE email = $1', [email]);
    if (playerRes.rows.length === 0) return res.status(400).json({ error: 'Email не найден' });
    res.json({ success: true, message: 'Письмо отправлено (заглушка)' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка восстановления' });
  }
});

// ============ ПОЛУЧИТЬ СОСТОЯНИЕ ============
app.get('/api/state', authenticateToken, async (req, res) => {
  try {
    const playerRes = await pool.query('SELECT id, username, email, role, race, crystals FROM players WHERE id = $1', [req.user.id]);
    const cityRes = await pool.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    const city = cityRes.rows[0];

        const buildingsRes = await pool.query(
      `SELECT id, city_id, type, level, grid_x, grid_y,
              build_started_at AT TIME ZONE 'UTC' AS build_started_at,
              build_ends_at AT TIME ZONE 'UTC' AS build_ends_at,
              build_builders, build_needed, trained_count, scientists,
              resurrect_ends_at AT TIME ZONE 'UTC' AS resurrect_ends_at,
              resurrect_units, workers,
              research_active, research_speed, research_underground
       FROM buildings
       WHERE city_id IN (SELECT id FROM cities WHERE player_id = $1)
       ORDER BY id`,
      [req.user.id]
    );
    const armyRes = await pool.query(
      'SELECT * FROM armies WHERE city_id IN (SELECT id FROM cities WHERE player_id = $1) ORDER BY id',
      [req.user.id]
    );
    const logRes = await pool.query('SELECT * FROM event_log WHERE player_id = $1 ORDER BY created_at DESC LIMIT 30', [req.user.id]);
    const mapRes = await pool.query('SELECT * FROM map_cells ORDER BY y, x');
        const trainingRes = await pool.query(
      `SELECT q.id, q.city_id, q.unit_type, q.count,
              q.started_at AT TIME ZONE 'UTC' AS started_at,
              q.ends_at AT TIME ZONE 'UTC' AS ends_at,
              q.builders, q.needed, q.building_id
       FROM training_queue q
       WHERE q.city_id IN (SELECT id FROM cities WHERE player_id = $1)
       ORDER BY q.id`,
      [req.user.id]
    );

    res.json({
      player: playerRes.rows[0],
      city,
      buildings: buildingsRes.rows,
      army: armyRes.rows,
      log: logRes.rows,
      map: mapRes.rows,
      training: trainingRes.rows,
      server_now: Date.now(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка получения состояния' });
  }
});

// ============ ПОСТРОИТЬ ЗДАНИЕ (ТРАНЗАКЦИЯ + БЛОКИРОВКА КЛЕТКИ) ============
app.post('/api/build', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { type, cellId, gridX, gridY, buildersUsed } = req.body;
    if (!type) return res.status(400).json({ error: 'Не указан тип здания' });
    if (!cellId && (gridX === undefined || gridY === undefined)) {
      return res.status(400).json({ error: 'Не указаны параметры постройки' });
    }

    const base = BUILDING_COSTS[type];
    const rules = BUILDING_RULES[type];
    if (!base || !rules) return res.status(400).json({ error: 'Неизвестный тип здания' });

    await client.query('BEGIN');

    const cityRes = await client.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    const city = cityRes.rows[0];
    if (!city) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Город не найден' });
    }

    const buildCount = await client.query(
      `SELECT COUNT(*) FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE c.player_id = $1 AND b.build_ends_at IS NOT NULL`,
      [req.user.id]
    );
    if (parseInt(buildCount.rows[0].count) >= 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Уже идёт строительство (лимит: 1)' });
    }

    let cellRes;
    if (cellId) {
      cellRes = await client.query(
        `SELECT tc.id, tc.building_id, tc.cell_type
         FROM territory_cells tc
         JOIN territories t ON t.id = tc.territory_id
         WHERE t.player_id = $1 AND tc.id = $2
         LIMIT 1 FOR UPDATE OF tc`,
        [req.user.id, cellId]
      );
    } else {
      cellRes = await client.query(
        `SELECT tc.id, tc.building_id, tc.cell_type
         FROM territory_cells tc
         JOIN territories t ON t.id = tc.territory_id
         WHERE t.player_id = $1
           AND tc.local_x = $2 AND tc.local_y = $3
         ORDER BY tc.cell_type DESC
         LIMIT 1 FOR UPDATE OF tc`,
        [req.user.id, gridX, gridY]
      );
    }

    if (cellRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Клетка не найдена' });
    }
    if (cellRes.rows[0].building_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Клетка уже занята' });
    }

    const isCity = cellRes.rows[0].cell_type === 'city';

    const SETTLEMENT_ALLOWED = [
      'alchemist', 'sawmill', 'quarry', 'goldmine', 'farm', 'steelmine',
      'vision_sanctuary', 'reflection_chamber'
    ];
    const SETTLEMENT_ONLY = [
      'farm', 'steelmine', 'vision_sanctuary', 'reflection_chamber'
    ];

    if (!isCity) {
      if (!SETTLEMENT_ALLOWED.includes(type)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Строится только в городе' });
      }
    } else {
      if (SETTLEMENT_ONLY.includes(type)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Строится только в посёлке' });
      }
    }

    if (rules.maxPerCity) {
      const cnt = await client.query(
        'SELECT COUNT(*) FROM buildings WHERE city_id = $1 AND type = $2',
        [city.id, type]
      );
      if (parseInt(cnt.rows[0].count) >= rules.maxPerCity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Во владении может быть построено не более ${rules.maxPerCity} зданий данного типа` });
      }
    }

    for (const [resource, val] of Object.entries(base)) {
      if ((city[resource] || 0) < val) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Не хватает ${resource}` });
      }
    }

    for (const [resource, val] of Object.entries(base)) {
      await client.query(`UPDATE cities SET ${resource} = ${resource} - $1 WHERE id = $2`, [val, city.id]);
    }

    let initialScientists = 0;
    if (type === 'alchemist') {
      initialScientists = 15;
      if (city.population < initialScientists) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения для учёных' });
      }
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [initialScientists, city.id]);
      city.population -= initialScientists;
    }

    let initialWorkers = 0;
    if (type === 'sawmill' || type === 'quarry' || type === 'goldmine' || type === 'farm' || type === 'steelmine') {
      initialWorkers = 10;
      if (city.population < initialWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения для рабочих' });
      }
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [initialWorkers, city.id]);
      city.population -= initialWorkers;
    }

    const instantMode = req.body.instant === true && req.user.role === 'admin';
    const need = rules.builders;
    let used = 0;
    let timeSec = 0;

    if (!instantMode) {
      used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, need)
        : Math.min(Number(buildersUsed), need);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      timeSec = Math.max(1, Math.round(rules.time * need / used));
    }

    let newBuilding;
    if (instantMode) {
      newBuilding = await client.query(
        `INSERT INTO buildings (city_id, type, level, grid_x, grid_y, build_started_at, build_ends_at, build_builders, build_needed, scientists, workers)
         VALUES ($1, $2, 1, $3, $4, NULL, NULL, 0, 0, $5, $6)
         RETURNING *`,
        [city.id, type, gridX ?? null, gridY ?? null, initialScientists, initialWorkers]
      );
    } else {
      newBuilding = await client.query(
        `INSERT INTO buildings (city_id, type, level, grid_x, grid_y,
          build_started_at, build_ends_at, build_builders, build_needed, scientists, workers)
         VALUES ($1, $2, 1, $3, $4, NOW(), NOW() + ($5 || ' seconds')::interval, $6, $7, $8, $9)
         RETURNING *`,
        [city.id, type, gridX ?? null, gridY ?? null, timeSec, used, need, initialScientists, initialWorkers]
      );
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
    }

    await client.query(
      `UPDATE territory_cells SET building_id = $1 WHERE id = $2`,
      [newBuilding.rows[0].id, cellRes.rows[0].id]
    );

    await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, `Начато строительство: ${type}`]);

    await client.query('COMMIT');
    res.json({ success: true, building: newBuilding.rows[0], timeSec });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error(err);
    res.status(500).json({ error: 'Ошибка постройки' });
  } finally {
    client.release();
  }
});

// ============ УЛУЧШИТЬ ЗДАНИЕ (С ТАЙМЕРОМ) ============
app.post('/api/upgrade', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { type, buildingId, buildersUsed } = req.body;
    if (!type && !buildingId) return res.status(400).json({ error: 'Не указан тип или id здания' });

    await client.query('BEGIN');

    const cityRes = await client.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    const city = cityRes.rows[0];
    if (!city) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Город не найден' });
    }

    let buildingRes;
    if (buildingId) {
      buildingRes = await client.query(
        `SELECT b.* FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2
         FOR UPDATE OF b`,
        [req.user.id, buildingId]
      );
    } else {
      buildingRes = await client.query(
        `SELECT b.* FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.type = $2
         ORDER BY b.id LIMIT 1
         FOR UPDATE OF b`,
        [req.user.id, type]
      );
    }
    const building = buildingRes.rows[0];
    if (!building) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Здание не найдено' });
    }

    if (building.build_ends_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Здание уже улучшается' });
    }

    const buildCount = await client.query(
      `SELECT COUNT(*) FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE c.player_id = $1 AND b.build_ends_at IS NOT NULL`,
      [req.user.id]
    );
    if (parseInt(buildCount.rows[0].count) >= 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Уже идёт строительство (лимит: 1)' });
    }

    const bType = building.type;
    if (bType === 'construction_academy' || bType === 'tavern') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: bType === 'tavern' ? 'Трактир не улучшается' : 'Строительная академия не улучшается' });
    }
    const base = BUILDING_COSTS[bType];
    const rules = BUILDING_RULES[bType];
    if (!base || !rules) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Неизвестный тип здания' });
    }

    // ==== РАТУША (уровни 2..5) ====
    if (bType === 'townhall') {
      const newLevel = building.level + 1;
      if (newLevel > 5) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 5' });
      }
      const idx = newLevel - 2;
      const costs = [1000, 2000, 4000, 8000];
      const costGold = costs[idx];
      const costWood = costs[idx];
      const costStone = costs[idx];
      const builderNums = [50, 70, 100, 150];
      const timeSecs = [100, 720, 10800, 86400];
      const need = builderNums[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3 WHERE id = $4',
        [costGold, costWood, costStone, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, need)
        : Math.min(Number(buildersUsed), need);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeSecs[idx] * need / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, need, newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Ратуша до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /РАТУША ====

    // ==== КУПЕЧЕСКОЕ УЧИЛИЩЕ (уровни 2..7) ====
    if (bType === 'merchant_school') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;

      const costGold = 1000 * (newLevel - 1) * 2;
      const costStone = [1000, 2000, 4000, 6000, 8000, 10000][idx];
      const costSteel = [0, 100, 300, 500, 800, 1100][idx];
      const costCrystals = newLevel === 6 ? 20 : newLevel === 7 ? 40 : 0;
      const timeHours = [6, 12, 18, 24, 30, 36][idx];
      const need = 200 + 20 * (newLevel - 1);

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, stone = stone - $2, steel = GREATEST(COALESCE(steel,0) - $3, 0) WHERE id = $4',
        [costGold, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, need)
        : Math.min(Number(buildersUsed), need);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours * 3600 * need / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, need, newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Купеческое училище до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /КУПЕЧЕСКОЕ УЧИЛИЩЕ ====

        // ==== ЖИЛИЩЕ (уровни 2..7) ====
    if (bType === 'house') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;

      const goldCosts = [500, 1000, 1500, 2250, 3000, 4500];
      const woodCosts = [1500, 3000, 6000, 15000, 40000, 60000];
      const stoneCosts = [650, 1300, 2600, 5000, 12500, 20000];
      const steelCosts = [0, 0, 0, 0, 2000, 3000];
      const crystalCosts = [0, 0, 0, 0, 10, 20];
      const timeHours = [1, 4, 8, 16, 32, 48];
      const needBuilders = [100, 150, 200, 250, 300, 350][idx];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, needBuilders)
        : Math.min(Number(buildersUsed), needBuilders);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * needBuilders / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, needBuilders, newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Жилище до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ЖИЛИЩЕ ====
    // ==== СКЛАД (уровни 2..7) ====
    if (bType === 'warehouse') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [2000, 4000, 8000, 16000, 32000, 64000];
      const woodCosts = [3000, 6000, 10000, 16000, 26000, 40000];
      const stoneCosts = [3000, 6000, 10000, 16000, 26000, 40000];
      const steelCosts = [200, 500, 1200, 2500, 4500, 8000];
      const crystalCosts = [0, 0, 0, 0, 20, 50];
      const timeHours = [1, 2, 5, 12, 28, 64];
      const needBuilders = [100, 150, 200, 300, 400, 500][idx];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, needBuilders)
        : Math.min(Number(buildersUsed), needBuilders);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * needBuilders / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, needBuilders, newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Склад до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /СКЛАД ====

    // ==== ЛЕСОПИЛКА (уровни 2..7) ====
    if (bType === 'sawmill') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [700, 1400, 2800, 5600, 11200, 22400];
      const stoneCosts = [300, 600, 1200, 2400, 4800, 9600];
      const timeHours = [1, 2, 4, 8, 16, 32];
      const builderNums = [100, 150, 200, 250, 300, 400];
      const costGold = goldCosts[idx];
      const costStone = stoneCosts[idx];
      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      await client.query('UPDATE cities SET gold = gold - $1, stone = stone - $2 WHERE id = $3', [costGold, costStone, city.id]);
      const curWorkers = building.workers || 0;
      const newWorkers = 10 * newLevel;
      const extraWorkers = Math.max(0, newWorkers - curWorkers);
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraWorkers, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraWorkers) used = Math.max(0, city.population - extraWorkers);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }
      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET build_started_at = NOW(), build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2, build_needed = $3, upgrade_to_level = $4 WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)', [req.user.id, `Начато улучшение: Лесопилка до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ЛЕСОПИЛКА ====

    // ==== КАРЬЕР (уровни 2..7) ====
    if (bType === 'quarry') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [700, 1400, 2800, 5600, 11200, 22400];
      const goldCosts = [300, 600, 1200, 2400, 4800, 9600];
      const timeHours = [1, 2, 4, 8, 16, 32];
      const builderNums = [100, 150, 200, 250, 300, 400];
      const costWood = woodCosts[idx];
      const costGold = goldCosts[idx];

      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }

      await client.query(
        'UPDATE cities SET wood = wood - $1, gold = gold - $2 WHERE id = $3',
        [costWood, costGold, city.id]
      );

      const curWorkers = building.workers || 0;
      const newWorkers = 10 * newLevel;
      const extraWorkers = Math.max(0, newWorkers - curWorkers);
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraWorkers, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraWorkers) used = Math.max(0, city.population - extraWorkers);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Карьер до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /КАРЬЕР ====

    // ==== ЗОЛОТАЯ ШАХТА (уровни 2..7) ====
    if (bType === 'goldmine') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [700, 1400, 2800, 5600, 11200, 22400];
      const stoneCosts = [300, 600, 1200, 2400, 4800, 9600];
      const timeHours = [1, 2, 4, 8, 16, 32];
      const builderNums = [100, 150, 200, 250, 300, 400];

      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      await client.query('UPDATE cities SET wood = wood - $1, stone = stone - $2 WHERE id = $3', [costWood, costStone, city.id]);

      const curWorkers = building.workers || 0;
      const newWorkers = 10 * newLevel;
      const extraWorkers = Math.max(0, newWorkers - curWorkers);
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraWorkers, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraWorkers) used = Math.max(0, city.population - extraWorkers);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }
      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET build_started_at = NOW(), build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2, build_needed = $3, upgrade_to_level = $4 WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Золотая шахта до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ЗОЛОТАЯ ШАХТА ====

    // ==== ФЕРМА (уровни 2..7) ====
    if (bType === 'farm') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [4000, 8000, 16000, 32000, 64000, 128000];
      const stoneCosts = [1500, 3000, 6000, 12000, 24000, 48000];
      const timeHours = [3, 6, 12, 24, 48, 96];
      const builderNums = [100, 150, 200, 250, 300, 400];

      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];

      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }

      await client.query(
        'UPDATE cities SET wood = wood - $1, stone = stone - $2 WHERE id = $3',
        [costWood, costStone, city.id]
      );

      const curWorkers = building.workers || 0;
      const newWorkers = 10 * newLevel;
      const extraWorkers = Math.max(0, newWorkers - curWorkers);

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraWorkers, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraWorkers) used = Math.max(0, city.population - extraWorkers);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Ферма до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ФЕРМА ====

    // ==== СТАЛЬНАЯ ШАХТА (уровни 2..7) ====
    if (bType === 'steelmine') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [200, 400, 800, 1600, 3200, 6400];
      const woodCosts = [2000, 4000, 8000, 16000, 32000, 64000];
      const stoneCosts = [2000, 4000, 8000, 16000, 32000, 64000];
      const timeHours = [3, 6, 12, 24, 48, 96];
      const builderNums = [100, 150, 200, 250, 300, 400];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3 WHERE id = $4',
        [costGold, costWood, costStone, city.id]
      );

      const curWorkers = building.workers || 0;
      const newWorkers = 10 * newLevel;
      const extraWorkers = Math.max(0, newWorkers - curWorkers);

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraWorkers, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraWorkers) used = Math.max(0, city.population - extraWorkers);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraWorkers) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Стальная шахта до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /СТАЛЬНАЯ ШАХТА ====

    // ==== УКРЕПЛЕНИЕ (уровни 2..7) ====
    if (bType === 'fortification') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [2000, 5000, 10000, 20000, 40000, 80000];
      const woodCosts = [10000, 20000, 40000, 80000, 160000, 320000];
      const stoneCosts = [4000, 9000, 18000, 36000, 72000, 144000];
      const steelCosts = [200, 500, 1000, 2000, 4000, 8000];
      const crystalCosts = [0, 0, 0, 0, 50, 80];
      const timeSecs = [43200, 86400, 172800, 345600, 691200, 1382400];
      const builderNums = [500, 1000, 1500, 2000, 2500, 3000];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeSecs[idx] * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Укрепление до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /УКРЕПЛЕНИЕ ====

    // ==== БАШНЯ (уровни 2..7) ====
    if (bType === 'tower') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [3000, 2000, 5000, 10000, 20000, 40000];
      const woodCosts = [16000, 32000, 64000, 128000, 256000, 512000];
      const stoneCosts = [9000, 22000, 48000, 96000, 192000, 384000];
      const steelCosts = [400, 1000, 2000, 4000, 8000, 16000];
      const crystalCosts = [0, 0, 0, 0, 50, 80];
      const timeSecs = [43200, 86400, 172800, 345600, 691200, 1382400];
      const builderNums = [1000, 1500, 2000, 2500, 3000, 4000];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeSecs[idx] * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Башня до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /БАШНЯ ====

    // ==== МАГИЧЕСКИЙ БАСТИОН (уровни 2..7) ====
    if (bType === 'magic_bastion') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [5000, 12000, 22000, 35000, 50000, 80000];
      const woodCosts = [30000, 50000, 80000, 110000, 150000, 220000];
      const stoneCosts = [20000, 35000, 60000, 80000, 110000, 160000];
      const steelCosts = [2000, 5000, 10000, 15000, 25000, 40000];
      const crystalCosts = [0, 20, 50, 75, 100, 150];
      const timeSecs = [86400, 172800, 259200, 345600, 432000, 518400];
      const builderNums = [1500, 2000, 2500, 3000, 3500, 4500];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeSecs[idx] * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Магический бастион до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /МАГИЧЕСКИЙ БАСТИОН ====

    // ==== ДВОР ДОЗОРНЫХ (уровни 2..7) ====
    if (bType === 'watch_yard') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [1500, 3000, 6000, 10000, 15000, 30000];
      const stoneCosts = [2000, 5000, 15000, 30000, 50000, 80000];
      const steelCosts = [0, 500, 1500, 3000, 6000, 10000];
      const crystalCosts = [0, 0, 0, 0, 25, 50];
      const timeHours = [4, 8, 16, 24, 48, 72];
      const builderNums = [500, 1000, 1500, 2000, 3000, 4000];

      const costGold = goldCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, stone = stone - $2, steel = GREATEST(COALESCE(steel,0) - $3, 0) WHERE id = $4',
        [costGold, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Двор дозорных до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ДВОР ДОЗОРНЫХ ====

    // ==== АКАДЕМИЯ ОТКРЫТИЙ (уровни 2..7) ====
    if (bType === 'discovery_academy') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [3000, 6000, 12000, 20000, 30000, 50000];
      const stoneCosts = [5000, 10000, 20000, 35000, 50000, 80000];
      const steelCosts = [0, 1000, 1500, 2000, 3000, 5000];
      const crystalCosts = [0, 0, 0, 25, 50, 80];
      const timeHours = [4, 8, 16, 24, 48, 72];
      const builderNums = [400, 800, 1200, 1500, 2000, 3000];

      const costGold = goldCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, stone = stone - $2, steel = GREATEST(COALESCE(steel,0) - $3, 0) WHERE id = $4',
        [costGold, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Академия открытий до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /АКАДЕМИЯ ОТКРЫТИЙ ====

// ==== КАЗЕМАТЫ (уровни 2..7) ====
    if (bType === 'dungeon') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [100000, 110000, 120000, 130000, 140000, 160000];
      const stoneCosts = [50000, 60000, 70000, 80000, 90000, 110000];
      const crystalCosts = [0, 0, 0, 0, 100, 150];
      const timeHours = [96, 120, 144, 168, 192, 240];
      const builderNums = [2500, 3000, 4000, 5000, 6000, 8000];

      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET wood = wood - $1, stone = stone - $2 WHERE id = $3',
        [costWood, costStone, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Казематы до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /КАЗЕМАТЫ ====

    // ==== КАЗАРМА СТРЕЛКОВ (уровни 2..7) ====
    if (bType === 'archer_barracks') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [20000, 50000, 100000, 150000, 220000, 300000];
      const woodCosts = [30000, 75000, 150000, 250000, 350000, 450000];
      const stoneCosts = [30000, 75000, 150000, 250000, 350000, 450000];
      const steelCosts = [10000, 25000, 50000, 90000, 130000, 180000];
      const timeHours = [24, 48, 96, 144, 240, 360];
      const builderNums = [1600, 1800, 2000, 2200, 2500, 2800];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Казарма стрелков до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /КАЗАРМА СТРЕЛКОВ ====

    // ==== АКАДЕМИЯ НЕБЕС (уровни 2..7) ====
    if (bType === 'sky_academy') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [15000, 40000, 80000, 130000, 200000, 260000];
      const woodCosts = [25000, 60000, 120000, 200000, 300000, 400000];
      const stoneCosts = [25000, 60000, 120000, 200000, 300000, 400000];
      const steelCosts = [8000, 20000, 40000, 70000, 110000, 150000];
      const timeHours = [24, 48, 96, 144, 240, 300];
      const builderNums = [1300, 1400, 1600, 1800, 2000, 2200];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }

      await client.query(
        'UPDATE cities SET gold = GREATEST(COALESCE(gold,0) - $1, 0), wood = GREATEST(COALESCE(wood,0) - $2, 0), stone = GREATEST(COALESCE(stone,0) - $3, 0), steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Академия небес до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /АКАДЕМИЯ НЕБЕС ====

    // ==== АКАДЕМИЯ МЕЧА (уровни 2..7) ====
    if (bType === 'sword_academy') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [2000, 5000, 10000, 16000, 24000, 36000];
      const woodCosts = [3000, 7000, 15000, 25000, 40000, 60000];
      const stoneCosts = [2000, 5000, 10000, 18000, 30000, 50000];
      const steelCosts = [500, 1000, 2000, 4000, 7000, 12000];
      const timeHours = [12, 24, 48, 96, 192, 384];
      const builderNums = [300, 400, 600, 800, 1000, 1200];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Академия меча до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /АКАДЕМИЯ МЕЧА ====

    // ==== КОНЮШНЯ (уровни 2..7) ====
    if (bType === 'cavalry_barracks') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [12000, 30000, 60000, 90000, 110000, 110000];
      const woodCosts = [20000, 50000, 100000, 150000, 220000, 300000];
      const stoneCosts = [15000, 35000, 70000, 120000, 160000, 200000];
      const steelCosts = [6000, 15000, 30000, 60000, 120000, 180000];
      const timeHours = [24, 48, 96, 144, 192, 240];
      const builderNums = [900, 1000, 1200, 1500, 1800, 2200];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }

      await client.query(
        'UPDATE cities SET gold = GREATEST(COALESCE(gold,0) - $1, 0), wood = GREATEST(COALESCE(wood,0) - $2, 0), stone = GREATEST(COALESCE(stone,0) - $3, 0), steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Конюшня до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /КОНЮШНЯ ====

    // ==== ХРАМ (уровни 2..7) ====
        // ==== ДОМ РАЗВЕДЧИКОВ (уровни 2..7) ====
    if (bType === 'scout_house') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [1000, 2000, 5000, 7000, 10000, 20000];
      const stoneCosts = [1500, 5000, 15000, 30000, 50000, 80000];
      const steelCosts = [0, 500, 1000, 2000, 3000, 5000];
      const crystalCosts = [0, 0, 0, 0, 25, 50];
      const timeSecs = [4, 8, 16, 24, 48, 72].map(h => h * 3600);
      const builderNums = [250, 300, 350, 400, 500, 600];
      const costGold = goldCosts[idx], costStone = stoneCosts[idx], costSteel = steelCosts[idx], costCrystals = crystalCosts[idx];
      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }
      await client.query(
        'UPDATE cities SET gold = gold - $1, stone = stone - $2, steel = GREATEST(COALESCE(steel,0) - $3, 0) WHERE id = $4',
        [costGold, costStone, costSteel, city.id]
      );
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' }); }
      const timeSec = Math.max(1, Math.round(timeSecs[idx] * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET build_started_at = NOW(), build_ends_at = NOW() + ($1 || ' seconds')::interval,
         build_builders = $2, build_needed = $3, upgrade_to_level = $4 WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Дом разведчиков до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ДОМ РАЗВЕДЧИКОВ ====

if (bType === 'temple') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [1000, 2000, 4000, 8000, 16000, 32000];
      const stoneCosts = [3000, 6000, 12000, 24000, 48000, 96000];
      const crystalCosts = [0, 0, 0, 0, 40, 60];
      const timeHours = [4, 8, 16, 24, 36, 48];
      const builderNums = [200, 250, 300, 350, 400, 500];

      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET wood = wood - $1, stone = stone - $2 WHERE id = $3',
        [costWood, costStone, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Храм до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ХРАМ ====

    // ==== ЛАБОРАТОРИЯ АЛХИМИКА (уровни 2..7) ====
    if (bType === 'alchemist') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const woodCosts = [500, 1000, 2500, 6000, 15000, 35000];
      const stoneCosts = [800, 1600, 4000, 10000, 25000, 60000];
      const crystalCosts = [0, 0, 0, 0, 40, 60];
      const timeHours = [1, 2, 5, 12, 28, 64];
      const builderNums = [200, 250, 300, 350, 400, 500];

      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET wood = wood - $1, stone = stone - $2 WHERE id = $3',
        [costWood, costStone, city.id]
      );

      const curSci = building.scientists || 0;
      const newSci = 15 * newLevel;
      const extraSci = Math.max(0, newSci - curSci);

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population - extraSci, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population - extraSci) used = Math.max(0, city.population - extraSci);
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      if (city.population < used + extraSci) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Лаборатория алхимика до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ЛАБОРАТОРИЯ АЛХИМИКА ====

    // ==== УЧИЛИЩЕ СЛУЖИТЕЛЕЙ (уровни 2..7) ====
    if (bType === 'servants') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [1500, 4000, 8000, 14000, 22000, 32000];
      const woodCosts = [2500, 6000, 12000, 20000, 32000, 50000];
      const stoneCosts = [1000, 3000, 6000, 12000, 20000, 32000];
      const steelCosts = [300, 800, 1500, 3000, 5000, 8000];
      const timeHours = [12, 24, 48, 96, 192, 384];
      const builderNums = [300, 400, 600, 800, 1000, 1200];
      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Училище служителей до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /УЧИЛИЩЕ СЛУЖИТЕЛЕЙ ====

    // ==== РЫНОК (уровни 2..7) ====
    if (bType === 'market') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [1000, 3000, 6000, 10000, 15000, 20000];
      const woodCosts = [2000, 6000, 12000, 18000, 25000, 35000];
      const stoneCosts = [2000, 6000, 12000, 18000, 25000, 35000];
      const steelCosts = [100, 300, 600, 1200, 2000, 3000];
      const crystalCosts = [0, 0, 0, 0, 15, 30];
      const timeHours = [2, 4, 8, 16, 32, 64];
      const builderNums = [200, 400, 700, 1000, 1500, 2000];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Рынок до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /РЫНОК ====

    // ==== СВЯТИЛИЩЕ ВИДЕНИЙ (уровни 2..7) ====
    if (bType === 'vision_sanctuary') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const stoneCosts = [800, 1600, 3000, 5000, 8000, 12000];
      const steelCosts = [0, 200, 200, 400, 800, 1500];
      const crystalCosts = [0, 0, 0, 0, 30, 60];
      const timeHours = [12, 18, 24, 30, 36, 42];
      const builderNums = [400, 600, 800, 1000, 1200, 1500];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];
      const need = builderNums[idx];
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }
      await client.query(
        'UPDATE cities SET stone = stone - $1, steel = GREATEST(COALESCE(steel,0) - $2, 0) WHERE id = $3',
        [costStone, costSteel, city.id]
      );
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, need)
        : Math.min(Number(buildersUsed), need);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }
      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * need / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);
      await client.query(
        `UPDATE buildings SET build_started_at = NOW(), build_ends_at = NOW() + ($1 || ' seconds')::interval,
         build_builders = $2, build_needed = $3, upgrade_to_level = $4 WHERE id = $5`,
        [timeSec, used, need, newLevel, building.id]
      );
      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Святилище видений до ур. ${newLevel}`]);
      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /СВЯТИЛИЩЕ ВИДЕНИЙ ====

    // ==== ПАЛАТА ОТРАЖЕНИЙ (уровни 2..7) ====
    if (bType === 'reflection_chamber') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const stoneCosts = [1600, 3200, 5000, 8000, 12000, 18000];
      const steelCosts = [0, 300, 500, 1000, 2000, 3500];
      const crystalCosts = [0, 0, 0, 0, 30, 60];
      const timeHours = [12, 18, 24, 30, 36, 42];
      const builderNums = [400, 600, 800, 1000, 1200, 1500];

      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if (costSteel > 0 && (city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET stone = stone - $1, steel = GREATEST(COALESCE(steel,0) - $2, 0) WHERE id = $3',
        [costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Палата отражений до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ПАЛАТА ОТРАЖЕНИЙ ====

    // ==== ХРАНИЛИЩЕ ЦЕННОСТЕЙ (уровни 2..7) ====
    if (bType === 'vault') {
      const newLevel = building.level + 1;
      if (newLevel > 7) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Максимальный уровень — 7' });
      }
      const idx = newLevel - 2;
      const goldCosts = [30000, 45000, 60000, 75000, 90000, 100000];
      const woodCosts = [40000, 90000, 160000, 250000, 360000, 500000];
      const stoneCosts = [40000, 90000, 160000, 250000, 360000, 500000];
      const steelCosts = [6000, 14000, 25000, 40000, 65000, 100000];
      const crystalCosts = [0, 0, 0, 0, 250, 500];
      const timeHours = [24, 48, 96, 144, 192, 240];
      const builderNums = [3000, 4000, 5000, 6000, 7500, 9000];

      const costGold = goldCosts[idx];
      const costWood = woodCosts[idx];
      const costStone = stoneCosts[idx];
      const costSteel = steelCosts[idx];
      const costCrystals = crystalCosts[idx];

      if (city.gold < costGold) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает золота' }); }
      if (city.wood < costWood) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает дерева' }); }
      if (city.stone < costStone) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает камня' }); }
      if ((city.steel || 0) < costSteel) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает стали' }); }
      if (costCrystals > 0) {
        const pRes = await client.query('SELECT crystals FROM players WHERE id = $1', [req.user.id]);
        const cr = pRes.rows[0]?.crystals || 0;
        if (cr < costCrystals) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Не хватает кристаллов' }); }
        await client.query('UPDATE players SET crystals = crystals - $1 WHERE id = $2', [costCrystals, req.user.id]);
      }

      await client.query(
        'UPDATE cities SET gold = gold - $1, wood = wood - $2, stone = stone - $3, steel = GREATEST(COALESCE(steel,0) - $4, 0) WHERE id = $5',
        [costGold, costWood, costStone, costSteel, city.id]
      );

      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, builderNums[idx])
        : Math.min(Number(buildersUsed), builderNums[idx]);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(timeHours[idx] * 3600 * builderNums[idx] / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, builderNums[idx], newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: Хранилище ценностей до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    }
    // ==== /ХРАНИЛИЩЕ ЦЕННОСТЕЙ ====

    const multiplier = building.level === 0 ? 1 : building.level * 0.8;
    const cost = {};
    for (const [resName, val] of Object.entries(base)) {
      cost[resName] = Math.floor(val * multiplier);
    }

    for (const [resource, val] of Object.entries(cost)) {
      if ((city[resource] || 0) < val) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Не хватает ${resource}` });
      }
    }

    for (const [resource, val] of Object.entries(cost)) {
      await client.query(`UPDATE cities SET ${resource} = ${resource} - $1 WHERE id = $2`, [val, city.id]);
    }

    const newLevel = building.level + 1;

    if (rules.time > 0 && rules.builders > 0) {
      const need = rules.builders;
      let used = (buildersUsed === undefined || buildersUsed === null)
        ? Math.min(city.population, need)
        : Math.min(Number(buildersUsed), need);
      if (used > city.population) used = city.population;
      if (used <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно выделить хотя бы одного строителя' });
      }

      const timeSec = Math.max(1, Math.round(rules.time * need / used));
      await client.query('UPDATE cities SET population = population - $1 WHERE id = $2', [used, city.id]);

      await client.query(
        `UPDATE buildings SET
           build_started_at = NOW(),
           build_ends_at = NOW() + ($1 || ' seconds')::interval,
           build_builders = $2,
           build_needed = $3,
           upgrade_to_level = $4
         WHERE id = $5`,
        [timeSec, used, need, newLevel, building.id]
      );

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `Начато улучшение: ${bType} до ур. ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, timeSec, newLevel });
    } else {
      await client.query('UPDATE buildings SET level = $1 WHERE id = $2', [newLevel, building.id]);

            if (bType === 'townhall') {
        await client.query('UPDATE cities SET level = $1 WHERE id = $2', [newLevel, city.id]);
        await recomputeMaxPopulation(city.id);
        await recomputeStorageLimit(city.id);
      }
      if (bType === 'house') await recomputeMaxPopulation(city.id);
      if (bType === 'warehouse') {
        const newStorage = Math.floor(10000 * (2 + 0.5 * (newLevel - 1)));
        await client.query('UPDATE cities SET storage_limit = GREATEST(storage_limit, $1) WHERE id = $2', [newStorage, city.id]);
      }

      await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [req.user.id, `${bType} улучшен до уровня ${newLevel}`]);

      await client.query('COMMIT');
      return res.json({ success: true, newLevel });
    }
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка улучшения:', err);
    res.status(500).json({ error: 'Ошибка улучшения' });
  } finally {
    client.release();
  }
});

// ============ СНЕСТИ ЗДАНИЕ ============
app.post('/api/demolish', authenticateToken, async (req, res) => {
  try {
    const { type, buildingId } = req.body;
    if (!type && !buildingId) return res.status(400).json({ error: 'Не указан тип или id здания' });

    let buildingRes;
    if (buildingId) {
      buildingRes = await pool.query(
        `SELECT b.* FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2`,
        [req.user.id, buildingId]
      );
    } else {
      buildingRes = await pool.query(
        `SELECT b.* FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.type = $2
         ORDER BY b.id LIMIT 1`,
        [req.user.id, type]
      );
    }
    if (buildingRes.rows.length === 0) return res.status(404).json({ error: 'Здание не найдено' });

    const building = buildingRes.rows[0];
    if (building.type === 'townhall') return res.status(400).json({ error: 'Ратушу снести нельзя' });

        await pool.query('UPDATE territory_cells SET building_id = NULL WHERE building_id = $1', [building.id]);
    await pool.query('DELETE FROM buildings WHERE id = $1', [building.id]);
    if (building.type === 'warehouse' || building.type === 'townhall') {
      await recomputeStorageLimit(building.city_id);
    }
    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, `Снесено здание: ${building.type}`]);

    res.json({ success: true });
  } catch (err) {
    console.error('Ошибка сноса:', err);
    res.status(500).json({ error: 'Ошибка сноса здания' });
  }
});

// ============ НАНЯТЬ ВОЙСКА ============
app.post('/api/recruit', authenticateToken, async (req, res) => {
  try {
    const { unitType } = req.body;
    const cityRes = await pool.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    const city = cityRes.rows[0];
    if (!city) return res.status(404).json({ error: 'Город не найден' });

    const unitCosts = {
      warrior: { gold: 30, food: 20, population: 2 },
      archer: { gold: 40, food: 25, population: 2 },
      cavalry: { gold: 60, food: 40, population: 2 },
      servants: { gold: 10, wood: 8, food: 1, population: 4 },
      sky: { gold: 40, food: 40, steel: 10, population: 40 },
      monk: { gold: 60, food: 450, steel: 70, population: 20 },
    };
    const cost = unitCosts[unitType];
    if (!cost) return res.status(400).json({ error: 'Неизвестный тип войск' });

    const requiredBuildings = {
      warrior: ['barracks', 'sword_academy'],
      archer: ['barracks', 'archer_barracks'],
      cavalry: ['barracks', 'cavalry_barracks'],
      servants: ['servants'],
      sky: ['sky_academy'],
      monk: ['monastery'],
    };
    const allowed = requiredBuildings[unitType] || [];
    if (allowed.length > 0) {
      const bRes = await pool.query(
        `SELECT b.type FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.type = ANY($2::text[]) AND b.level > 0`,
        [req.user.id, allowed]
      );
      if (bRes.rows.length === 0) {
        return res.status(400).json({ error: 'Нужно соответствующее здание' });
      }
    }

    for (const [resName, val] of Object.entries(cost)) {
      if (resName === 'population') continue;
      if ((city[resName] || 0) < val) {
        return res.status(400).json({ error: `Не хватает ${resName}` });
      }
    }
    if (city.population < cost.population) {
      return res.status(400).json({ error: 'Недостаточно населения' });
    }

    const updates = [];
    const params = [];
    let idx = 1;
    for (const [resName, val] of Object.entries(cost)) {
      if (resName === 'population') continue;
      updates.push(`${resName} = ${resName} - $${idx}`);
      params.push(val);
      idx++;
    }
    updates.push(`population = population - $${idx}`);
    params.push(cost.population);
    idx++;
    params.push(city.id);
    await pool.query(`UPDATE cities SET ${updates.join(', ')} WHERE id = $${idx}`, params);

    await pool.query(
      `INSERT INTO armies (city_id, unit_type, count) VALUES ($1, $2, 1)
       ON CONFLICT (city_id, unit_type) DO UPDATE SET count = armies.count + 1`,
      [city.id, unitType]
    );

    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, `Нанят ${unitType}`]);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка найма' });
  }
});

// ============ ТРЕНИРОВКА: ЗАКАЗАТЬ ============
app.post('/api/train', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { unitType, count, builders, buildingId } = req.body;
    const rule = TRAIN_RULES[unitType];
    if (!rule) return res.status(400).json({ error: 'Неизвестный тип юнита' });

    const cnt = Math.floor(Number(count));
    const maxTrainCount = unitType === 'servants' ? 300 : 100;
    if (!Number.isFinite(cnt) || cnt < 1 || cnt > maxTrainCount) {
      return res.status(400).json({ error: `Количество от 1 до ${maxTrainCount}` });
    }

    await client.query('BEGIN');

    const cityRes = await client.query('SELECT * FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    const city = cityRes.rows[0];
    if (!city) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Город не найден' });
    }

    let levelForTime = 1;

    if (unitType === 'reflector') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const reflRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'reflection_chamber' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (reflRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Палата отражений' });
      }
      const sch = reflRes.rows[0];
      const limits = [4, 6, 8, 10, 12, 14, 16];
      const limit = limits[Math.max(0, Math.min(6, sch.level - 1))];
      levelForTime = sch.level;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'reflector'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит отражателей: ${limit}. Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }
    if (unitType === 'seer') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const sanctuaryRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'vision_sanctuary' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (sanctuaryRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно Святилище видений' });
      }
      const sanctuary = sanctuaryRes.rows[0];
      const limits = [4, 6, 8, 10, 12, 14, 16];
      const limit = limits[Math.max(0, Math.min(6, Number(sanctuary.level) - 1))];
      levelForTime = sanctuary.level;
      const prepared = Number(sanctuary.trained_count || 0);
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'seer'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит провидцев: ${limit}. Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    if (unitType === 'servants') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const servantsRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'servants' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (servantsRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно Училище служителей' });
      }
      const servantsBld = servantsRes.rows[0];
      const queueLimits = [30, 45, 70, 100, 150, 220, 300];
      const limit = queueLimits[Math.max(0, Math.min(6, servantsBld.level - 1))];
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'servants'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Служителей. В очереди: ${inQueue}` });
      }
      levelForTime = servantsBld.level;
    }

    if (unitType === 'merchant') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const schoolRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'merchant_school' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (schoolRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужно Купеческое училище' });
      }
      const sch = schoolRes.rows[0];
      const limit = sch.level;
      levelForTime = sch.level;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'merchant'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит купцов: ${limit} (уровень училища). Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    if (unitType === 'warrior') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const swordRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'sword_academy' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (swordRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Академия меча' });
      }
      const sword = swordRes.rows[0];
      const queueLimits = [20, 30, 45, 60, 80, 100, 150];
      const limit = queueLimits[sword.level - 1] || 150;
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'warrior'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Воинов. В очереди: ${inQueue}` });
      }
      levelForTime = sword.level;
    }

    if (unitType === 'cavalry') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const cavRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'cavalry_barracks' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (cavRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Конюшня' });
      }
      const cav = cavRes.rows[0];
      const queueLimits = [10, 20, 35, 50, 70, 90, 110];
      const limit = queueLimits[cav.level - 1] || 110;
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'cavalry'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Всадников. В очереди: ${inQueue}` });
      }
      levelForTime = cav.level;
    }
    if (unitType === 'sky') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const skyAcadRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'sky_academy' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (skyAcadRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Академия небес' });
      }
      const skyAcad = skyAcadRes.rows[0];
      const queueLimits = [5, 10, 15, 20, 30, 50, 75];
      const limit = queueLimits[skyAcad.level - 1] || 75;
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'sky'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Летающих. В очереди: ${inQueue}` });
      }
      levelForTime = skyAcad.level;
    }
    if (unitType === 'archer') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const archRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'archer_barracks' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (archRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Казарма стрелков' });
      }
      const arch = archRes.rows[0];
      const queueLimits = [4, 8, 12, 18, 25, 35, 45];
      const limit = queueLimits[arch.level - 1] || 45;
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'archer'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Стрелков. В очереди: ${inQueue}` });
      }
      levelForTime = arch.level;
    }
    if (unitType === 'monk') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const monRes = await client.query(
        `SELECT b.id, b.level
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'monastery' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (monRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужен Монастырь' });
      }
      const mon = monRes.rows[0];
      const queueLimits = [3, 5, 10, 15, 25, 35, 50];
      const limit = queueLimits[mon.level - 1] || 50;
      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'monk'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Нельзя тренировать более ${limit} Монахов. В очереди: ${inQueue}` });
      }
      levelForTime = mon.level;
    }
    if (unitType === 'builder') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const acadRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'construction_academy' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (acadRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Строительная академия' });
      }
      const sch = acadRes.rows[0];
      levelForTime = 1;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'builder'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > 1) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит застройщиков: 1. Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    if (unitType === 'researcher') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const acadRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'discovery_academy' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (acadRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужна Академия открытий' });
      }
      const sch = acadRes.rows[0];
      const limit = sch.level;
      levelForTime = sch.level;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'researcher'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит исследователей: ${limit} (уровень академии). Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    if (unitType === 'watchman') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const houseRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'watch_yard' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (houseRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужен Двор дозорных' });
      }
      const sch = houseRes.rows[0];
      const limits = [10, 15, 20, 25, 30, 40, 50];
      const limit = limits[Math.max(0, Math.min(6, sch.level - 1))];
      levelForTime = sch.level;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'watchman'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит дозорных: ${limit} (уровень двора). Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    if (unitType === 'scout') {
      if (!buildingId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не указано здание' });
      }
      const scoutHouseRes = await client.query(
        `SELECT b.id, b.level, b.trained_count
         FROM buildings b
         JOIN cities c ON c.id = b.city_id
         WHERE c.player_id = $1 AND b.id = $2 AND b.type = 'scout_house' AND b.level > 0
         LIMIT 1`,
        [req.user.id, buildingId]
      );
      if (scoutHouseRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Нужен Дом разведчиков' });
      }
      const sch = scoutHouseRes.rows[0];
      const limits = [10, 15, 20, 25, 30, 40, 50];
      const limit = limits[Math.max(0, Math.min(6, Number(sch.level) - 1))];
      levelForTime = sch.level;
      const prepared = Number(sch.trained_count || 0);

      const queueRes = await client.query(
        `SELECT COALESCE(SUM(count), 0) AS cnt
         FROM training_queue
         WHERE building_id = $1 AND unit_type = 'scout'`,
        [buildingId]
      );
      const inQueue = Number(queueRes.rows[0]?.cnt || 0);
      if (prepared + inQueue + cnt > limit) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Лимит разведчиков: ${limit} (уровень Дома разведчиков). Подготовлено: ${prepared}, в очереди: ${inQueue}` });
      }
    }

    const totalGold = rule.gold * cnt;
    const totalPop = rule.population * cnt;
    const totalFood = (rule.food || 0) * cnt;
    const totalWood = (rule.wood || 0) * cnt;
    const totalStone = (rule.stone || 0) * cnt;
    const totalSteel = (rule.steel || 0) * cnt;

    if (city.gold < totalGold) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает золота' });
    }
    if (city.population < totalPop) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает населения' });
    }
    if (totalFood > 0 && city.food < totalFood) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает еды' });
    }
    if (totalWood > 0 && city.wood < totalWood) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает дерева' });
    }
    if (totalStone > 0 && city.stone < totalStone) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает камня' });
    }
    if (totalSteel > 0 && (city.steel || 0) < totalSteel) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает стали' });
    }

    await client.query(
      'UPDATE cities SET gold = gold - $1, population = population - $2, food = GREATEST(COALESCE(food,0) - $3, 0), wood = GREATEST(COALESCE(wood,0) - $4, 0), stone = GREATEST(COALESCE(stone,0) - $5, 0), steel = GREATEST(COALESCE(steel,0) - $6, 0) WHERE id = $7',
      [totalGold, totalPop, totalFood, totalWood, totalStone, totalSteel, city.id]
    );

    let baseTime = rule.baseTime;
    if (rule.levelTimes) {
      const idx = Math.max(0, Math.min(rule.levelTimes.length - 1, levelForTime - 1));
      baseTime = rule.levelTimes[idx];
    }
       const timeSec = Math.max(1, Math.round(baseTime * cnt));

    const existRes = await client.query(
      `SELECT id FROM training_queue WHERE building_id = $1 AND unit_type = $2 FOR UPDATE`,
      [buildingId || 0, unitType]
    );
    let qRes;
    if (existRes.rows.length > 0) {
      qRes = await client.query(
        `UPDATE training_queue
         SET count = count + $1,
             ends_at = GREATEST(ends_at, NOW()) + ($2 || ' seconds')::interval
         WHERE id = $3
         RETURNING id, city_id, unit_type, count,
                   started_at AT TIME ZONE 'UTC' AS started_at,
                   ends_at AT TIME ZONE 'UTC' AS ends_at,
                   builders, needed, building_id`,
        [cnt, timeSec, existRes.rows[0].id]
      );
    } else {
      qRes = await client.query(
        `INSERT INTO training_queue (city_id, unit_type, count, started_at, ends_at, builders, needed, building_id)
         VALUES ($1, $2, $3, NOW(), NOW() + ($4 || ' seconds')::interval, 0, 0, $5)
         RETURNING id, city_id, unit_type, count,
                   started_at AT TIME ZONE 'UTC' AS started_at,
                   ends_at AT TIME ZONE 'UTC' AS ends_at,
                   builders, needed, building_id`,
        [city.id, unitType, cnt, timeSec, buildingId || null]
      );
    }

    await client.query(
      'INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, `Заказан ${unitType} ×${cnt}`]
    );

    await client.query('COMMIT');
    res.json({ success: true, queue: qRes.rows[0], timeSec });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка заказа тренировки:', err);
    res.status(500).json({ error: 'Ошибка заказа тренировки' });
  } finally {
    client.release();
  }
});

// ============ ТРЕНИРОВКА: СМЕНА СТРОИТЕЛЕЙ ============
app.post('/api/train-workers', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { queueId, builders } = req.body;
    if (!queueId || builders === undefined || builders === null) {
      return res.status(400).json({ error: 'Не указаны параметры' });
    }

    await client.query('BEGIN');

    const qRes = await client.query(
      `SELECT q.id, q.city_id, q.builders, q.needed, q.ends_at, c.population
       FROM training_queue q
       JOIN cities c ON c.id = q.city_id
       WHERE q.id = $1 AND c.player_id = $2
       FOR UPDATE OF q`,
      [queueId, req.user.id]
    );
    if (qRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Заказ не найден' });
    }

    const q = qRes.rows[0];
    const oldBuilders = q.builders;
    const need = q.needed;
    let newBuilders = Math.max(1, Math.min(Number(builders), need));
    if (!Number.isFinite(newBuilders)) newBuilders = 1;

    if (newBuilders === oldBuilders) {
      await client.query('ROLLBACK');
      return res.json({ success: true, message: 'Без изменений' });
    }

    const diff = newBuilders - oldBuilders;
    if (diff > 0 && q.population < diff) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает населения' });
    }

    await client.query(
      'UPDATE cities SET population = population - $1 WHERE id = $2',
      [diff, q.city_id]
    );

    await client.query(
      `UPDATE training_queue SET
         builders = $1,
         ends_at = GREATEST(NOW(), NOW() + (ends_at - NOW()) * builders / $1::numeric)
       WHERE id = $2`,
      [newBuilders, queueId]
    );

    await client.query('COMMIT');

    const freshRes = await client.query(
      `SELECT id, city_id, unit_type, count,
              started_at AT TIME ZONE 'UTC' AS started_at,
              ends_at AT TIME ZONE 'UTC' AS ends_at,
              builders, needed
       FROM training_queue WHERE id = $1`,
      [queueId]
    );

    res.json({ success: true, queue: freshRes.rows[0] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка смены строителей на тренировке:', err);
    res.status(500).json({ error: 'Ошибка смены строителей' });
  } finally {
    client.release();
  }
});

// ============ ТРЕНИРОВКА: ОТМЕНА ЗАКАЗА ============
app.post('/api/train/cancel', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { queueId } = req.body;
    if (!queueId) return res.status(400).json({ error: 'Не указан заказ' });

    await client.query('BEGIN');

    const qRes = await client.query(
      `SELECT q.id, q.city_id, q.unit_type, q.count, q.builders, q.needed, c.player_id
       FROM training_queue q
       JOIN cities c ON c.id = q.city_id
       WHERE q.id = $1 AND c.player_id = $2
       FOR UPDATE OF q`,
      [queueId, req.user.id]
    );
    if (qRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Заказ не найден' });
    }

    const q = qRes.rows[0];
    const rule = TRAIN_RULES[q.unit_type];

    const refundGold = rule ? rule.gold * q.count : 0;
    const refundPop = (rule ? rule.population * q.count : 0) + q.builders;

    await client.query(
      'UPDATE cities SET gold = gold + $1, population = population + $2 WHERE id = $3',
      [refundGold, refundPop, q.city_id]
    );

    await client.query('DELETE FROM training_queue WHERE id = $1', [queueId]);

    await client.query(
      'INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [q.player_id, `Отменён заказ: ${q.unit_type} ×${q.count}`]
    );

    await client.query('COMMIT');
    res.json({ success: true, refundGold, refundPop });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка отмены тренировки:', err);
    res.status(500).json({ error: 'Ошибка отмены тренировки' });
  } finally {
    client.release();
  }
});

// ============ АДМИН: ВЫДАТЬ РЕСУРСЫ ============
app.post('/api/admin/resources', authenticateToken, isAdmin, async (req, res) => {
  try {
    const { playerId, resource, amount } = req.body;
    const allowed = ['gold', 'wood', 'stone', 'food', 'science', 'steel', 'population'];
    if (!allowed.includes(resource)) return res.status(400).json({ error: 'Неверный ресурс' });
    const cityRes = await pool.query('SELECT id FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [playerId]);
    if (cityRes.rows.length === 0) return res.status(404).json({ error: 'Игрок не найден' });
    await pool.query(`UPDATE cities SET ${resource} = ${resource} + $1 WHERE id = $2`, [amount, cityRes.rows[0].id]);
    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [playerId, `Админ выдал ${amount} ${resource}`]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка админ-действия' });
  }
});

// ============ АДМИН: ВЫДАТЬ КРИСТАЛЛЫ ============
app.post('/api/admin/crystals', authenticateToken, isAdmin, async (req, res) => {
  try {
    const { playerId, amount } = req.body;
    await pool.query('UPDATE players SET crystals = crystals + $1 WHERE id = $2', [amount, playerId]);
    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [playerId, `Админ выдал ${amount} кристаллов`]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка админ-действия' });
  }
});

// ============ АДМИН: СБРОСИТЬ РАСУ ============
app.post('/api/admin/reset-race', authenticateToken, isAdmin, async (req, res) => {
  try {
    const { playerId } = req.body;
    if (!playerId) return res.status(400).json({ error: 'Не указан игрок' });

    const result = await pool.query(
      'UPDATE players SET race = NULL WHERE id = $1 RETURNING id, username, race',
      [playerId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Игрок не найден' });
    }

    await pool.query(
      'INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [playerId, 'Администратор сбросил вашу расу. Выберите расу заново.']
    );

    res.json({ success: true, player: result.rows[0] });
  } catch (err) {
    console.error('Ошибка сброса расы:', err);
    res.status(500).json({ error: 'Ошибка сброса расы' });
  }
});

// ============ АДМИН: ПОЛУЧИТЬ ВСЕХ ИГРОКОВ ============
app.get('/api/admin/players', authenticateToken, isAdmin, async (req, res) => {
  try {
    const playersRes = await pool.query('SELECT id, username, email, role, race, crystals, created_at FROM players ORDER BY id');
    res.json({ players: playersRes.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка получения игроков' });
  }
});

// ============ АДМИН: ОЧИСТИТЬ ВСЕ ЗДАНИЯ (кроме ратуши) ============
app.post('/api/admin/clear-buildings', authenticateToken, isAdmin, async (req, res) => {
  try {
    const cityRes = await pool.query('SELECT id FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    if (cityRes.rows.length === 0) return res.status(404).json({ error: 'Город не найден' });

    await pool.query(
      `UPDATE territory_cells SET building_id = NULL
       WHERE territory_id IN (SELECT id FROM territories WHERE player_id = $1)`,
      [req.user.id]
    );

    await pool.query(
      `DELETE FROM buildings WHERE city_id IN (SELECT id FROM cities WHERE player_id = $1) AND type != 'townhall'`,
      [req.user.id]
    );

    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, 'Администратор очистил все здания (кроме ратуши).']);

    res.json({ success: true });
  } catch (err) {
    console.error('Ошибка очистки зданий:', err);
    res.status(500).json({ error: 'Ошибка очистки зданий' });
  }
});

// ============ АДМИН: УДАЛИТЬ МУСОРНЫЕ ЗДАНИЯ ============
app.post('/api/admin/cleanup-orphan-buildings', authenticateToken, isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `DELETE FROM buildings
       WHERE id NOT IN (
         SELECT building_id FROM territory_cells WHERE building_id IS NOT NULL
       )
       AND type != 'townhall'
       RETURNING id`
    );
    res.json({ success: true, deleted: result.rows.length });
  } catch (err) {
    console.error('Ошибка очистки мусорных зданий:', err);
    res.status(500).json({ error: 'Ошибка очистки' });
  }
});

// ============ АДМИН: ЗАВЕРШИТЬ ОДНУ СТРОЙКУ ============
app.post('/api/admin/finish-building', authenticateToken, isAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const { buildingId } = req.body;
    if (!buildingId) return res.status(400).json({ error: 'Не указано здание' });

    await client.query('BEGIN');

    const bRes = await client.query(
      `SELECT b.id, b.city_id, b.type, b.level, b.build_builders, b.upgrade_to_level, b.scientists, b.workers, c.player_id
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND b.build_ends_at IS NOT NULL
       FOR UPDATE OF b`,
      [buildingId]
    );
    if (bRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Стройка не найдена' });
    }

    const b = bRes.rows[0];
    if (b.build_builders > 0) {
      await client.query('UPDATE cities SET population = population + $1 WHERE id = $2', [b.build_builders, b.city_id]);
    }
    if (b.upgrade_to_level) {
      await client.query('UPDATE buildings SET level = $1 WHERE id = $2', [b.upgrade_to_level, b.id]);
      if (b.type === 'alchemist') {
        const newSci = 15 * b.upgrade_to_level;
        const curSci = b.scientists || 0;
        const diff = Math.max(0, newSci - curSci);
        await client.query('UPDATE buildings SET scientists = $1 WHERE id = $2', [newSci, b.id]);
        if (diff > 0) {
          await client.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
        }
      }
      if (b.type === 'sawmill' || b.type === 'quarry' || b.type === 'goldmine' || b.type === 'farm' || b.type === 'steelmine') {
        const newWk = 10 * b.upgrade_to_level;
        const curWk = b.workers || 0;
        const diff = Math.max(0, newWk - curWk);
        await client.query('UPDATE buildings SET workers = $1 WHERE id = $2', [newWk, b.id]);
        if (diff > 0) await client.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
      }
    }
    await client.query(
      'UPDATE buildings SET build_started_at = NULL, build_ends_at = NULL, build_builders = 0, build_needed = 0, upgrade_to_level = NULL WHERE id = $1',
      [b.id]
    );
    await client.query('COMMIT');

    await recomputeMaxPopulation(b.city_id);
    await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [b.player_id, b.upgrade_to_level
        ? `Админ завершил улучшение: ${b.type} (ур. ${b.upgrade_to_level})`
        : `Админ завершил стройку: ${b.type} (ур. ${b.level})`]);

    res.json({ success: true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка завершения стройки:', err);
    res.status(500).json({ error: 'Ошибка завершения стройки' });
  } finally {
    client.release();
  }
});

// ============ АДМИН: ЗАВЕРШИТЬ ВСЕ СТРОЙКИ ИГРОКА ============
app.post('/api/admin/finish-buildings', authenticateToken, isAdmin, async (req, res) => {
  try {
    const due = await pool.query(
      `SELECT b.id, b.city_id, b.type, b.level, b.build_builders, b.upgrade_to_level, b.scientists, b.workers, c.player_id
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.build_ends_at IS NOT NULL AND c.player_id = $1`,
      [req.user.id]
    );
    let finished = 0;
    for (const b of due.rows) {
      if (b.build_builders > 0) {
        await pool.query('UPDATE cities SET population = population + $1 WHERE id = $2', [b.build_builders, b.city_id]);
      }
      if (b.upgrade_to_level) {
        await pool.query('UPDATE buildings SET level = $1 WHERE id = $2', [b.upgrade_to_level, b.id]);
        if (b.type === 'alchemist') {
          const newSci = 15 * b.upgrade_to_level;
          const curSci = b.scientists || 0;
          const diff = Math.max(0, newSci - curSci);
          await pool.query('UPDATE buildings SET scientists = $1 WHERE id = $2', [newSci, b.id]);
          if (diff > 0) {
            await pool.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
          }
        }
        if (b.type === 'sawmill' || b.type === 'quarry' || b.type === 'goldmine' || b.type === 'farm' || b.type === 'steelmine') {
          const newWk = 10 * b.upgrade_to_level;
          const curWk = b.workers || 0;
          const diff = Math.max(0, newWk - curWk);
          await pool.query('UPDATE buildings SET workers = $1 WHERE id = $2', [newWk, b.id]);
          if (diff > 0) await pool.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
        }
      }
      await pool.query(
        'UPDATE buildings SET build_started_at = NULL, build_ends_at = NULL, build_builders = 0, build_needed = 0, upgrade_to_level = NULL WHERE id = $1',
        [b.id]
      );
      await recomputeMaxPopulation(b.city_id);
      await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [b.player_id, b.upgrade_to_level
          ? `Админ завершил улучшение: ${b.type} (ур. ${b.upgrade_to_level})`
          : `Админ завершил стройку: ${b.type} (ур. ${b.level})`]);
      finished++;
    }
    res.json({ success: true, finished });
  } catch (err) {
    console.error('Ошибка завершения строек:', err);
    res.status(500).json({ error: 'Ошибка завершения строек' });
  }
});

// ============ УБЕЖИЩЕ: ПЕРЕМЕЩЕНИЕ ВОЙСК ============
app.post('/api/shelter/move', authenticateToken, async (req, res) => {
  try {
    const { unitType, amount, direction } = req.body;
    const allowed = ['warrior', 'archer', 'cavalry', 'servants', 'sky', 'monk', 'merchant'];
    if (!allowed.includes(unitType)) return res.status(400).json({ error: 'Неизвестный тип войск' });
    const amt = Math.floor(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Неверное количество' });
    if (direction !== 'to_shelter' && direction !== 'to_city') return res.status(400).json({ error: 'Неверное направление' });

    const cityRes = await pool.query('SELECT id FROM cities WHERE player_id = $1 ORDER BY id ASC LIMIT 1', [req.user.id]);
    if (cityRes.rows.length === 0) return res.status(404).json({ error: 'Город не найден' });
    const cityId = cityRes.rows[0].id;

    const aRes = await pool.query(
      'SELECT id, count, shelter_count FROM armies WHERE city_id = $1 AND unit_type = $2',
      [cityId, unitType]
    );
    if (aRes.rows.length === 0) return res.status(400).json({ error: 'Нет таких войск' });
    const row = aRes.rows[0];

    if (direction === 'to_shelter') {
      if (row.count < amt) return res.status(400).json({ error: 'Недостаточно войск в городе' });
      await pool.query(
        'UPDATE armies SET count = count - $1, shelter_count = COALESCE(shelter_count, 0) + $1 WHERE id = $2',
        [amt, row.id]
      );
    } else {
      if ((row.shelter_count || 0) < amt) return res.status(400).json({ error: 'Недостаточно войск в убежище' });
      await pool.query(
        'UPDATE armies SET count = count + $1, shelter_count = COALESCE(shelter_count, 0) - $1 WHERE id = $2',
        [amt, row.id]
      );
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Ошибка убежища:', err);
    res.status(500).json({ error: 'Ошибка убежища' });
  }
});

// ============ ХРАМ: ВОСКРЕШЕНИЕ ВОЙСК ============
app.post('/api/temple/resurrect', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { buildingId } = req.body;
    if (!buildingId) return res.status(400).json({ error: 'Не указано здание' });

    await client.query('BEGIN');

    const bRes = await client.query(
      `SELECT b.id, b.city_id, b.type, b.level, b.resurrect_ends_at, b.resurrect_units,
              c.player_id, c.gold, c.food, c.population, c.max_population
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND b.type = 'temple' AND c.player_id = $2
       FOR UPDATE OF b`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Храм не найден' });
    }
    const b = bRes.rows[0];

    if (b.resurrect_ends_at && new Date(b.resurrect_ends_at) > new Date()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Здание занято воскрешением войск' });
    }

    const pct = [30, 33, 37, 40, 43, 47, 50][Math.max(0, Math.min(6, b.level - 1))] || 30;

    const armyRes = await client.query(
      `SELECT unit_type, COALESCE(fallen_count, 0) AS fallen_count
       FROM armies
       WHERE city_id = $1 AND COALESCE(fallen_count, 0) > 0`,
      [b.city_id]
    );
    if (armyRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Нет погибших воинов' });
    }

    const toResurrect = {};
    let totalCount = 0;
    for (const row of armyRes.rows) {
      const fallen = Number(row.fallen_count);
      const n = Math.max(1, Math.floor(fallen * pct / 100));
      toResurrect[row.unit_type] = n;
      totalCount += n;
    }

    const costGold = totalCount * 2;
    const costFood = totalCount * 1;
    if (b.gold < costGold) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает золота' });
    }
    if (b.food < costFood) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает еды' });
    }

    const timeSec = totalCount * 6;
    await client.query(
      'UPDATE cities SET gold = gold - $1, food = food - $2 WHERE id = $3',
      [costGold, costFood, b.city_id]
    );

    for (const [ut, n] of Object.entries(toResurrect)) {
      await client.query(
        'UPDATE armies SET fallen_count = GREATEST(COALESCE(fallen_count, 0) - $1, 0) WHERE city_id = $2 AND unit_type = $3',
        [n, b.city_id, ut]
      );
    }

    await client.query(
      `UPDATE buildings SET resurrect_ends_at = NOW() + ($1 || ' seconds')::interval, resurrect_units = $2 WHERE id = $3`,
      [timeSec, JSON.stringify(toResurrect), buildingId]
    );

    await client.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [req.user.id, `Начато воскрешение: ${totalCount} воинов`]);

    await client.query('COMMIT');
    res.json({ success: true, timeSec, totalCount });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка воскрешения:', err);
    res.status(500).json({ error: 'Ошибка воскрешения' });
  } finally {
    client.release();
  }
});

// ============ ПРОИЗВОДСТВО РЕСУРСОВ (РАЗ В ЧАС) ============


setInterval(async () => {
  try {
    const citiesRes = await pool.query(`
      SELECT c.*, p.race,
             w.bonus_gold, w.bonus_wood, w.bonus_stone, w.bonus_food, w.bonus_science,
             w.bonus_population, w.bonus_storage
      FROM cities c
      JOIN players p ON p.id = c.player_id
      LEFT JOIN territories t ON t.player_id = c.player_id
      LEFT JOIN worlds w ON w.id = t.world_id
    `);
    for (const city of citiesRes.rows) {
      const buildingsRes = await pool.query(
        'SELECT * FROM buildings WHERE city_id IN (SELECT id FROM cities WHERE player_id = $1) AND build_ends_at IS NULL',
        [city.player_id]
      );
      let gold = 0, wood = 0, stone = 0, food = 0, science = 0, steel = 0;
      let popGrowth = 1;

      for (const b of buildingsRes.rows) {
        if (b.level <= 0) continue;
        if (b.type === 'sawmill') {
          const sw = b.workers || 0;
          const maxSW = 10 * b.level;
          const baseSW = 15 + 3 * (b.level - 1);
          if (maxSW > 0 && sw > 0) wood += Math.floor(baseSW * (sw / maxSW));
        }
        if (b.type === 'quarry') {
          const sw = b.workers || 0;
          const maxSW = 10 * b.level;
          const baseSW = 15 + 3 * (b.level - 1);
          if (maxSW > 0 && sw > 0) stone += Math.floor(baseSW * (sw / maxSW));
        }
        if (b.type === 'farm') {
          const sw = b.workers || 0;
          const maxSW = 10 * b.level;
          const baseSW = 15 + 5 * (b.level - 1);
          if (maxSW > 0 && sw > 0) food += Math.floor(baseSW * (sw / maxSW));
        }
        if (b.type === 'goldmine') {
          const sw = b.workers || 0;
          const maxSW = 10 * b.level;
          const baseSW = 45 + 9 * (b.level - 1);
          if (maxSW > 0 && sw > 0) gold += Math.floor(baseSW * (sw / maxSW));
        }
        if (b.type === 'steelmine') {
          const sw = b.workers || 0;
          const maxSW = 10 * b.level;
          const baseSW = 6 + 5 * (b.level - 1);
          if (maxSW > 0 && sw > 0) steel += Math.floor(baseSW * (sw / maxSW));
        }
        if (b.type === 'alchemist') science += Math.floor((b.scientists || 0) / 3);
                if (b.type === 'house')     popGrowth += b.level + 1;
      }

      const raceBonus = RACE_BONUSES[city.race] || {};
      if (raceBonus.gold)  gold  *= raceBonus.gold;
      if (raceBonus.wood)  wood  *= raceBonus.wood;
      if (raceBonus.stone) stone *= raceBonus.stone;
      if (raceBonus.food)  food  *= raceBonus.food;
      if (raceBonus.steel) steel *= raceBonus.steel;

      if (city.bonus_gold)  gold  *= Number(city.bonus_gold);
      if (city.bonus_wood)  wood  *= Number(city.bonus_wood);
      if (city.bonus_stone) stone *= Number(city.bonus_stone);
      if (city.bonus_food)  food  *= Number(city.bonus_food);
      if (city.bonus_science) science *= Number(city.bonus_science);
      if (city.bonus_population) popGrowth *= Number(city.bonus_population);

      const storageLimit = Math.floor(city.storage_limit * (Number(city.bonus_storage) || 1));
      const SALARY_RATES = { servants: 0.1, warrior: 0.4, cavalry: 0.6, sky: 0.7, archer: 0.9, monk: 6.1 };
      const armiesRows = await pool.query('SELECT unit_type, count FROM armies WHERE city_id = $1', [city.id]);
      let soldierPay = 0;
      for (const ar of armiesRows.rows) {
        const rate = SALARY_RATES[ar.unit_type];
        if (rate) soldierPay += rate * (Number(ar.count) || 0);
      }
      soldierPay = Math.floor(soldierPay);
      if (soldierPay > 0) {
        const ng = (Number(city.gold) || 0) - soldierPay;
        if (ng < 0) {
          await pool.query('UPDATE cities SET gold = 0 WHERE id = $1', [city.id]);
          for (const ar of armiesRows.rows) {
            const rate = SALARY_RATES[ar.unit_type] || 0;
            if (rate) {
              const desert = Math.ceil((soldierPay - (Number(city.gold) || 0)) / rate);
              await pool.query('UPDATE armies SET count = GREATEST(count - $1, 0) WHERE city_id = $2 AND unit_type = $3', [desert, city.id, ar.unit_type]);
            }
          }
          await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
            [city.player_id, 'Не хватило золота на жалование — часть войск дезертировала']);
        } else {
          await pool.query('UPDATE cities SET gold = $1 WHERE id = $2', [ng, city.id]);
        }
      }
      const foodLimit = Math.floor(storageLimit * 0.3);
      const steelLimit = Math.floor(storageLimit * 0.3);

      await pool.query(
        `UPDATE cities SET 
          gold = CASE
            WHEN gold >= $2 THEN GREATEST(gold - CEIL((gold - $2) * 0.02), $2)
            ELSE GREATEST(LEAST(gold + $1, $2), 0)
          END,
          wood = CASE
            WHEN wood >= $2 THEN GREATEST(wood - CEIL((wood - $2) * 0.02), $2)
            ELSE LEAST(wood + $3, $2)
          END,
          stone = CASE
            WHEN stone >= $2 THEN GREATEST(stone - CEIL((stone - $2) * 0.02), $2)
            ELSE LEAST(stone + $4, $2)
          END,
          food = CASE
            WHEN food >= $6 THEN GREATEST(food - CEIL((food - $6) * 0.02), $6)
            ELSE LEAST(food + $5, $6)
          END,
          science = CASE
            WHEN science >= $2 THEN GREATEST(science - CEIL((science - $2) * 0.02), $2)
            ELSE LEAST(science + $7, $2)
          END,
          steel = CASE
            WHEN steel >= $9 THEN GREATEST(steel - CEIL((steel - $9) * 0.02), $9)
            ELSE LEAST(steel + $8, $9)
          END,
          population = CASE
            WHEN population >= max_population THEN GREATEST(population - CEIL((population - max_population) * 0.05), max_population)
            ELSE LEAST(population + $10, max_population)
          END
         WHERE id = $11`,
        [Math.floor((Number(city.gold) || 0) - (Number(city.soldier_pay) || 0)), storageLimit, Math.floor(wood), Math.floor(stone), Math.floor(food), foodLimit, Math.floor(science), Math.floor(steel), steelLimit, Math.floor(popGrowth), city.id]
      );
    }
  } catch (err) {
    console.error('Ошибка производства:', err);
  }
}, 3600000);

// ============ ЗАВЕРШЕНИЕ ТРЕНИРОВОК (КАЖДЫЕ 5 СЕК) ============
setInterval(async () => {
  try {
    const rows = await pool.query(
      `SELECT q.id, q.city_id, q.unit_type, q.count, q.building_id,
              b.level AS building_level, c.player_id,
              EXTRACT(EPOCH FROM (q.ends_at - NOW())) AS rem_sec
       FROM training_queue q
       JOIN buildings b ON b.id = q.building_id
       JOIN cities c ON c.id = q.city_id`
    );
    for (const q of rows.rows) {
      const rule = TRAIN_RULES[q.unit_type];
      if (!rule) continue;
      let step = rule.baseTime;
      if (rule.levelTimes) {
        const idx = Math.max(0, Math.min(rule.levelTimes.length - 1, (q.building_level || 1) - 1));
        step = rule.levelTimes[idx];
      }
      const remSec = Number(q.rem_sec);
      const nextSec = remSec - (q.count - 1) * step;
      if (nextSec <= 0) {
        const finished = Math.min(q.count, Math.floor((-nextSec) / step) + 1);
        if (q.unit_type === 'monk' || q.unit_type === 'archer' || q.unit_type === 'sky' || q.unit_type === 'cavalry' || q.unit_type === 'warrior' || q.unit_type === 'servants') {
          await pool.query(
            'INSERT INTO armies (city_id, unit_type, count) VALUES ($1, $2, $3) ON CONFLICT (city_id, unit_type) DO UPDATE SET count = armies.count + $3',
            [q.city_id, q.unit_type, finished]
          );
        } else {
          await pool.query(
            'UPDATE buildings SET trained_count = COALESCE(trained_count, 0) + $1 WHERE id = $2',
            [finished, q.building_id]
          );
        }
        const left = q.count - finished;
        if (left <= 0) {
          await pool.query('DELETE FROM training_queue WHERE id = $1', [q.id]);
        } else {
          await pool.query('UPDATE training_queue SET count = $1 WHERE id = $2', [left, q.id]);
        }
        await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
          [q.player_id, `Обучен ${q.unit_type} ×${finished}`]);
      }
    }
  } catch (err) {
    console.error('Ошибка завершения тренировок:', err);
  }
}, 5000);

// ============ ЗАВЕРШЕНИЕ СТРОЕК И УЛУЧШЕНИЙ (КАЖДЫЕ 5 СЕК) ============
setInterval(async () => {
  try {
    const due = await pool.query(
      `SELECT b.id, b.city_id, b.type, b.level, b.build_builders, b.upgrade_to_level, b.scientists, b.workers, c.player_id
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.build_ends_at IS NOT NULL AND b.build_ends_at <= NOW()`
    );
    for (const b of due.rows) {
      if (b.build_builders > 0) {
        await pool.query('UPDATE cities SET population = population + $1 WHERE id = $2',
          [b.build_builders, b.city_id]);
      }
      if (b.upgrade_to_level) {
        await pool.query('UPDATE buildings SET level = $1 WHERE id = $2', [b.upgrade_to_level, b.id]);
      }
      await pool.query(
        'UPDATE buildings SET build_started_at = NULL, build_ends_at = NULL, build_builders = 0, build_needed = 0, upgrade_to_level = NULL WHERE id = $1',
        [b.id]
      );

            if (b.upgrade_to_level) {
        const lvl = b.upgrade_to_level;
        if (b.type === 'townhall') {
          await pool.query('UPDATE cities SET level = $1 WHERE id = $2', [lvl, b.city_id]);
          await recomputeMaxPopulation(b.city_id);
          await recomputeStorageLimit(b.city_id);
        } else if (b.type === 'house') {
          await recomputeMaxPopulation(b.city_id);
        } else if (b.type === 'warehouse') {
          await recomputeStorageLimit(b.city_id);
        } else if (b.type === 'alchemist') {
          const newSci = 15 * lvl;
          const curSci = b.scientists || 0;
          const diff = Math.max(0, newSci - curSci);
          await pool.query('UPDATE buildings SET scientists = $1 WHERE id = $2', [newSci, b.id]);
          if (diff > 0) {
            await pool.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
          }
        } else if (b.type === 'sawmill' || b.type === 'quarry' || b.type === 'goldmine' || b.type === 'farm' || b.type === 'steelmine') {
          const newWk = 10 * lvl;
          const curWk = b.workers || 0;
          const diff = Math.max(0, newWk - curWk);
          await pool.query('UPDATE buildings SET workers = $1 WHERE id = $2', [newWk, b.id]);
          if (diff > 0) await pool.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) - $1, 0) WHERE id = $2', [diff, b.city_id]);
        }
      } else {
        await recomputeMaxPopulation(b.city_id);
        if (b.type === 'warehouse' || b.type === 'townhall') await recomputeStorageLimit(b.city_id);
      }
      await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [b.player_id, b.upgrade_to_level
          ? `Улучшено: ${b.type} (ур. ${b.upgrade_to_level})`
          : `Построено: ${b.type} (ур. ${b.level})`]);
    }

    // Завершение воскрешений в храме
    const resDue = await pool.query(
      `SELECT b.id, b.city_id, b.type, b.resurrect_units, c.player_id
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.type = 'temple' AND b.resurrect_ends_at IS NOT NULL AND b.resurrect_ends_at <= NOW()`
    );
    for (const b of resDue.rows) {
      const units = b.resurrect_units || {};
      for (const [ut, cnt] of Object.entries(units)) {
        const n = Number(cnt);
        if (!n || n <= 0) continue;
        await pool.query(
          `UPDATE armies SET count = count + $1 WHERE city_id = $2 AND unit_type = $3`,
          [n, b.city_id, ut]
        );
      }
      await pool.query(
        'UPDATE buildings SET resurrect_ends_at = NULL, resurrect_units = NULL WHERE id = $1',
        [b.id]
      );
      await pool.query('INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
        [b.player_id, 'Войска воскрешены в Храме']);
    }
  } catch (err) {
    console.error('Ошибка завершения строек:', err);
  }
}, 5000);

// ============ СМЕНА СТРОИТЕЛЕЙ НА СТРОЙКЕ ============
app.post('/api/build-workers', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { buildingId, builders } = req.body;
    if (!buildingId || builders === undefined || builders === null) {
      return res.status(400).json({ error: 'Не указаны параметры' });
    }

    await client.query('BEGIN');

    const bRes = await client.query(
      `SELECT b.id, b.city_id, b.build_builders, b.build_needed, b.build_ends_at,
              c.population
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND c.player_id = $2
       FOR UPDATE OF b`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Здание не найдено' });
    }
    const b = bRes.rows[0];
    if (!b.build_ends_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Здание уже построено' });
    }

    const oldBuilders = b.build_builders;
    const need = b.build_needed;
    let newBuilders = Math.max(1, Math.min(Number(builders), need));
    if (!Number.isFinite(newBuilders)) newBuilders = 1;

    if (newBuilders === oldBuilders) {
      await client.query('ROLLBACK');
      return res.json({ success: true, message: 'Без изменений' });
    }

    const diff = newBuilders - oldBuilders;
    if (diff > 0 && b.population < diff) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Не хватает населения' });
    }

    if (diff !== 0) {
      await client.query(
        'UPDATE cities SET population = population - $1 WHERE id = $2',
        [diff, b.city_id]
      );
    }

    await client.query(
      `UPDATE buildings SET
         build_builders = $1,
         build_ends_at = GREATEST(NOW(), NOW() + (build_ends_at - NOW()) * build_builders / $1::numeric)
       WHERE id = $2`,
      [newBuilders, buildingId]
    );

    await client.query('COMMIT');

    const freshRes = await client.query(
      `SELECT build_started_at AT TIME ZONE 'UTC' AS build_started_at,
              build_ends_at AT TIME ZONE 'UTC' AS build_ends_at,
              build_builders, build_needed
       FROM buildings WHERE id = $1`,
      [buildingId]
    );

    res.json({ success: true, building: freshRes.rows[0] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка смены строителей:', err);
    res.status(500).json({ error: 'Ошибка смены строителей' });
  } finally {
    client.release();
  }
});

// ============ СПИСОК МИРОВ ============
app.get('/api/worlds', async (req, res) => {
  try {
    const worldsRes = await pool.query(`
      SELECT id, name, description, is_active,
             bonus_gold, bonus_wood, bonus_stone, bonus_food, bonus_science,
             bonus_population, bonus_speed, bonus_attack, bonus_storage,
             build_speed, recruit_speed, pve_difficulty, loot_bonus
      FROM worlds ORDER BY id
    `);
    res.json({ worlds: worldsRes.rows });
  } catch (err) {
    console.error('Ошибка получения миров:', err);
    res.status(500).json({ error: 'Ошибка получения миров' });
  }
});

// ============ ВЫБОР РАСЫ ============
app.post('/api/set-race', authenticateToken, async (req, res) => {
  try {
    const { race } = req.body;
    const allowedRaces = ['human', 'dwarf', 'barbarian', 'orc'];
    if (!allowedRaces.includes(race)) {
      return res.status(400).json({ error: 'Недопустимая раса' });
    }

    const userId = req.user.id || req.user.userId;

    const result = await pool.query(
      `UPDATE players SET race = $1 WHERE id = $2 AND race IS NULL RETURNING id, username, email, role, race, crystals`,
      [race, userId]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Раса уже выбрана или игрок не найден' });
    }

    await pool.query(
      'INSERT INTO event_log (player_id, message) VALUES ($1, $2)',
      [userId, `Вы выбрали расу: ${race}`]
    );

    const { territory, created } = await assignTerritoryIfNeeded(pool, userId, race);

    res.json({ success: true, player: result.rows[0], territory, created });
  } catch (err) {
    console.error('Ошибка выбора расы:', err);
    res.status(500).json({ error: 'Ошибка сохранения расы' });
  }
});

// ============ КАРТА ТЕРРИТОРИИ ============
app.get('/api/territory', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id || req.user.userId;

    const t = await pool.query(
      `SELECT * FROM territories WHERE player_id = $1`, [userId]
    );
    if (!t.rows.length) {
      return res.json({ success: true, territory: null, cells: [], settlements: [] });
    }

    const territory = t.rows[0];

        const cells = await pool.query(
      `SELECT tc.*, b.type AS building_type, b.level AS building_level,
              b.build_ends_at AT TIME ZONE 'UTC' AS build_ends_at,
              b.build_builders, b.build_needed, b.trained_count
       FROM territory_cells tc
       LEFT JOIN buildings b ON b.id = tc.building_id
       WHERE tc.territory_id = $1
       ORDER BY tc.cell_type, tc.settlement_id NULLS FIRST, tc.cell_number`,
      [territory.id]
    );

    const settlements = await pool.query(
      `SELECT * FROM settlements WHERE territory_id = $1 ORDER BY id`,
      [territory.id]
    );

    res.json({
      success: true,
      territory,
      cells: cells.rows,
      settlements: settlements.rows,
    });
  } catch (err) {
    console.error('Ошибка получения территории:', err);
    res.status(500).json({ error: 'Ошибка получения территории' });
  }
});

// ============ УЧЁНЫЕ АЛХИМИКА: ИЗМЕНИТЬ КОЛИЧЕСТВО ============
app.post('/api/alchemist/scientists', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { buildingId, scientists } = req.body;
    const newSci = Math.floor(Number(scientists));
    if (!Number.isFinite(newSci) || newSci < 0) {
      return res.status(400).json({ error: 'Неверное значение' });
    }
    await client.query('BEGIN');
    const bRes = await client.query(
      `SELECT b.id, b.city_id, b.level, b.scientists
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND c.player_id = $2 AND b.type = 'alchemist'
       FOR UPDATE OF b`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Не найдено' });
    }
    const b = bRes.rows[0];
    const maxSci = 15 * b.level;
    if (newSci > maxSci) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Слишком много учёных' });
    }
    const curSci = b.scientists || 0;
    const diff = curSci - newSci;
    if (diff < 0) {
      const cityRes = await client.query('SELECT population FROM cities WHERE id = $1', [b.city_id]);
      if (cityRes.rows[0].population < -diff) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }
    }
    await client.query(
      'UPDATE cities SET population = GREATEST(COALESCE(population,0) + $1, 0) WHERE id = $2',
      [diff, b.city_id]
    );
    await client.query('UPDATE buildings SET scientists = $1 WHERE id = $2', [newSci, buildingId]);
    await client.query('COMMIT');
    res.json({ success: true, scientists: newSci });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка установки учёных:', err);
    res.status(500).json({ error: 'Ошибка установки учёных' });
  } finally {
    client.release();
  }
});

// ============ ЛЕСОПИЛКА: РАБОЧИЕ ============
app.post('/api/sawmill/workers', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    const { buildingId, workers } = req.body;
    const newWorkers = Math.floor(Number(workers));
    if (!Number.isFinite(newWorkers) || newWorkers < 0) return res.status(400).json({ error: 'Неверное значение' });
    await client.query('BEGIN');
    const bRes = await client.query(
      `SELECT b.id, b.city_id, b.level, b.workers FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND c.player_id = $2 AND b.type IN ('sawmill', 'quarry', 'goldmine', 'farm', 'steelmine') FOR UPDATE OF b`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Не найдено' });
    }
    const b = bRes.rows[0];
    const maxWorkers = 10 * b.level;
    if (newWorkers > maxWorkers) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Слишком много рабочих' });
    }
    const curWorkers = b.workers || 0;
    const diff = curWorkers - newWorkers;
    if (diff < 0) {
      const cityRes = await client.query('SELECT population FROM cities WHERE id = $1', [b.city_id]);
      if (cityRes.rows[0].population < -diff) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Не хватает населения' });
      }
    }
    await client.query('UPDATE cities SET population = GREATEST(COALESCE(population,0) + $1, 0) WHERE id = $2', [diff, b.city_id]);
    await client.query('UPDATE buildings SET workers = $1 WHERE id = $2', [newWorkers, buildingId]);
    await client.query('COMMIT');
    res.json({ success: true, workers: newWorkers });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('Ошибка установки рабочих:', err);
    res.status(500).json({ error: 'Ошибка установки рабочих' });
  } finally { client.release(); }
});

// ============ АКАДЕМИЯ ОТКРЫТИЙ: УПРАВЛЕНИЕ ИССЛЕДОВАНИЯМИ ============
app.post('/api/discovery/toggle', authenticateToken, async (req, res) => {
  try {
    const { buildingId } = req.body;
    if (!buildingId) return res.status(400).json({ error: 'Не указано здание' });
    const bRes = await pool.query(
      `SELECT b.id, b.research_active
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND b.type = 'discovery_academy' AND c.player_id = $2`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) return res.status(404).json({ error: 'Академия не найдена' });
    const cur = !!bRes.rows[0].research_active;
    const next = !cur;
    await pool.query('UPDATE buildings SET research_active = $1 WHERE id = $2', [next, buildingId]);
    res.json({ success: true, research_active: next });
  } catch (err) {
    console.error('Ошибка toggle исследования:', err);
    res.status(500).json({ error: 'Ошибка' });
  }
});

app.post('/api/discovery/speed', authenticateToken, async (req, res) => {
  try {
    const { buildingId, speed } = req.body;
    if (!buildingId || !speed) return res.status(400).json({ error: 'Не указаны параметры' });
    if (!['slow','normal','fast'].includes(speed)) return res.status(400).json({ error: 'Неверная скорость' });
    const bRes = await pool.query(
      `SELECT b.id
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND b.type = 'discovery_academy' AND c.player_id = $2`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) return res.status(404).json({ error: 'Академия не найдена' });
    await pool.query('UPDATE buildings SET research_speed = $1 WHERE id = $2', [speed, buildingId]);
    res.json({ success: true, research_speed: speed });
  } catch (err) {
    console.error('Ошибка скорости исследования:', err);
    res.status(500).json({ error: 'Ошибка' });
  }
});

app.post('/api/discovery/underground', authenticateToken, async (req, res) => {
  try {
    const { buildingId, underground } = req.body;
    if (!buildingId) return res.status(400).json({ error: 'Не указано здание' });
    const bRes = await pool.query(
      `SELECT b.id, b.research_active
       FROM buildings b
       JOIN cities c ON c.id = b.city_id
       WHERE b.id = $1 AND b.type = 'discovery_academy' AND c.player_id = $2`,
      [buildingId, req.user.id]
    );
    if (bRes.rows.length === 0) return res.status(404).json({ error: 'Академия не найдена' });
    if (bRes.rows[0].research_active) {
      return res.status(400).json({ error: 'Нельзя изменить, пока идут исследования' });
    }
    const val = !!underground;
    await pool.query('UPDATE buildings SET research_underground = $1 WHERE id = $2', [val, buildingId]);
    res.json({ success: true, research_underground: val });
  } catch (err) {
    console.error('Ошибка подземелья:', err);
    res.status(500).json({ error: 'Ошибка' });
  }
});

// ============ ЭТАЛОН РАСКЛАДКИ ГОРОДА ============
app.get('/api/layout', async (req, res) => {
  try {
    const r = await pool.query('SELECT data FROM game_layout WHERE id = 1');
    res.json({ layout: r.rows[0]?.data || null });
  } catch (err) {
    console.error('Ошибка получения эталона:', err);
    res.status(500).json({ error: 'Ошибка получения эталона' });
  }
});

app.post('/api/layout', authenticateToken, isAdmin, async (req, res) => {
  try {
    const { data } = req.body;
    if (!data || typeof data !== 'object') {
      return res.status(400).json({ error: 'Нет данных' });
    }
    await pool.query(
      `INSERT INTO game_layout (id, data, updated_at) VALUES (1, $1, NOW())
       ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = NOW()`,
      [JSON.stringify(data)]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Ошибка сохранения эталона:', err);
    res.status(500).json({ error: 'Ошибка сохранения эталона' });
  }
});

// ============ ЗАПУСК СЕРВЕРА ============
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  console.log('WebSocket подключён');
  ws.on('close', () => console.log('WebSocket отключён'));
});

initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
  });
});
