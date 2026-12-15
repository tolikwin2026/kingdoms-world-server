-- Таблица игроков
CREATE TABLE IF NOT EXISTS players (
  id SERIAL PRIMARY KEY,
  username VARCHAR(50) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(20) DEFAULT 'player',
  crystals INTEGER DEFAULT 0,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Город игрока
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
  max_population INTEGER DEFAULT 50,
  storage_limit INTEGER DEFAULT 2000,
  x INTEGER DEFAULT 5,
  y INTEGER DEFAULT 5,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Здания города
CREATE TABLE IF NOT EXISTS buildings (
  id SERIAL PRIMARY KEY,
  city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  level INTEGER DEFAULT 0,
  UNIQUE(city_id, type)
);

-- Армия игрока
CREATE TABLE IF NOT EXISTS armies (
  id SERIAL PRIMARY KEY,
  city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
  unit_type VARCHAR(50) NOT NULL,
  count INTEGER DEFAULT 0,
  UNIQUE(city_id, unit_type)
);

-- Карта мира (регионы)
CREATE TABLE IF NOT EXISTS map_cells (
  id SERIAL PRIMARY KEY,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  type VARCHAR(20) DEFAULT 'empty',
  owner_city_id INTEGER REFERENCES cities(id) ON DELETE SET NULL,
  name VARCHAR(100),
  UNIQUE(x, y)
);

-- Лог событий
CREATE TABLE IF NOT EXISTS event_log (
  id SERIAL PRIMARY KEY,
  player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Начальная карта 10×10
INSERT INTO map_cells (x, y, type, name) VALUES
  (5, 5, 'city', 'Эльдорас')
ON CONFLICT (x, y) DO NOTHING;

-- Заполняем остальные клетки
DO $$
BEGIN
  FOR i IN 0..9 LOOP
    FOR j IN 0..9 LOOP
      IF NOT (i = 5 AND j = 5) THEN
        INSERT INTO map_cells (x, y, type, name)
        VALUES (i, j, 
          CASE 
            WHEN random() < 0.12 THEN 'resource'
            WHEN random() < 0.06 THEN 'enemy'
            WHEN random() < 0.04 THEN 'neutral'
            ELSE 'empty'
          END,
          CASE 
            WHEN random() < 0.12 THEN 'Ресурсы'
            WHEN random() < 0.06 THEN 'Враг'
            WHEN random() < 0.04 THEN 'Нейтрал'
            ELSE NULL
          END
        )
        ON CONFLICT (x, y) DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;
END $$;
