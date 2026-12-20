// server/territory.js
// Выдача территории игроку при выборе расы.
// Идемпотентно: повторный вызов возвращает уже существующую землю.

const RACE_TEMPLATES = {
  barbarian: { name: 'Варвары', biome: 'snow',     food: 500, steel: 200, stone: 300 },
  orc:       { name: 'Орки',    biome: 'swamp',    food: 400, steel: 300, stone: 200 },
  dwarf:     { name: 'Гномы',   biome: 'mountain', food: 300, steel: 400, stone: 500 },
  human:     { name: 'Люди',    biome: 'plains',   food: 600, steel: 200, stone: 200 },
};

const SETTLEMENT_OFFSETS = [
  { dx: -10, dy: -8 },
  { dx:  10, dy: -8 },
  { dx: -10, dy:  8 },
  { dx:  10, dy:  8 },
];

function buildCityCells(ox, oy) {
  const cells = [];
  let n = 1;
  cells.push({ cell_number: n++, local_x: ox, local_y: oy });
  for (let r = 1; r <= 4 && cells.length < 51; r++) {
    for (let q = -r; q <= r && cells.length < 51; q++) {
      for (let s = -r; s <= r && cells.length < 51; s++) {
        if (Math.max(Math.abs(q), Math.abs(s), Math.abs(q + s)) !== r) continue;
        cells.push({ cell_number: n++, local_x: ox + q, local_y: oy + s });
      }
    }
  }
  return cells;
}

function buildSettlementCells(cx, cy) {
  const offsets = [
    [-1, -1], [0, -1], [1, -1],
    [-1,  0],          [1,  0],
    [-1,  1], [0,  1], [1,  1],
  ];
  return offsets.map(([dx, dy], i) => ({
    cell_number: i + 1,
    local_x: cx + dx,
    local_y: cy + dy,
  }));
}

async function assignTerritoryIfNeeded(pool, playerId, race) {
  const existing = await pool.query(
    `SELECT * FROM territories WHERE player_id = $1`, [playerId]
  );
  if (existing.rows.length) {
    return { territory: existing.rows[0], created: false };
  }

  const tpl = RACE_TEMPLATES[race];
  if (!tpl) throw new Error('Неизвестная раса: ' + race);

  const p = await pool.query(
    `SELECT world_id FROM players WHERE id = $1`, [playerId]
  );
  const worldId = p.rows[0]?.world_id ?? 1;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Ищем свободный origin: шаг 100, диапазон -2000..2000
    let origin = null;
    for (let attempt = 0; attempt < 100 && !origin; attempt++) {
      const candX = (Math.floor(Math.random() * 40) - 20) * 100;
      const candY = (Math.floor(Math.random() * 40) - 20) * 100;
      const clash = await client.query(
        `SELECT 1 FROM territories
         WHERE world_id = $1
           AND ABS(origin_x - $2) < 100
           AND ABS(origin_y - $3) < 100
         LIMIT 1`,
        [worldId, candX, candY]
      );
      if (clash.rows.length === 0) origin = { x: candX, y: candY };
    }
    if (!origin) throw new Error('Не удалось найти свободный участок');

    // land_type по расе
    const LAND_BY_RACE = {
      human: 'grass',
      barbarian: 'snow',
      dwarf: 'mountain',
      orc: 'swamp',
    };
    const landType = LAND_BY_RACE[race] || 'grass';

    const terr = await client.query(
      `INSERT INTO territories (player_id, world_id, race, origin_x, origin_y, land_type)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [playerId, worldId, race, origin.x, origin.y, landType]
    );
    const territoryId = terr.rows[0].id;

    const cityCells = buildCityCells(origin.x, origin.y);
    await client.query(
      `INSERT INTO cities
         (player_id, name, level, gold, wood, steel, stone, food, science,
          population, max_population, storage_limit, x, y, world_id)
       VALUES ($1,$2,1, 1000, 500, $3, $4, $5, 0, 10, 20, 5000, $6, $7, $8)`,
      [playerId, `Город (${tpl.name})`, tpl.steel, tpl.stone, tpl.food,
       origin.x, origin.y, worldId]
    );
    for (const c of cityCells) {
      await client.query(
        `INSERT INTO territory_cells
           (territory_id, cell_type, cell_number, local_x, local_y)
         VALUES ($1,'city',$2,$3,$4)`,
        [territoryId, c.cell_number, c.local_x, c.local_y]
      );
    }

    for (let i = 0; i < 4; i++) {
      const off = SETTLEMENT_OFFSETS[i];
      const sx = origin.x + off.dx;
      const sy = origin.y + off.dy;
      const s = await client.query(
        `INSERT INTO settlements (territory_id, name, x, y, food, steel, stone)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [territoryId, `Поселение ${i + 1}`, sx, sy,
         Math.floor(tpl.food / 4), Math.floor(tpl.steel / 4), Math.floor(tpl.stone / 4)]
      );
      const settlementId = s.rows[0].id;
      const scells = buildSettlementCells(sx, sy);
      for (const c of scells) {
        await client.query(
          `INSERT INTO territory_cells
             (territory_id, settlement_id, cell_type, cell_number, local_x, local_y)
           VALUES ($1,$2,'settlement',$3,$4,$5)`,
          [territoryId, settlementId, c.cell_number, c.local_x, c.local_y]
        );
      }
    }

    await client.query('COMMIT');
    return { territory: terr.rows[0], created: true };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { assignTerritoryIfNeeded, RACE_TEMPLATES };
