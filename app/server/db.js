// MariaDB access + schema for Bike Journey.
const mysql = require('mysql2/promise');

let pool;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    sub VARCHAR(255) NOT NULL UNIQUE,
    username VARCHAR(128) NOT NULL,
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    avatar JSON,
    weight_kg FLOAT NOT NULL DEFAULT 75,
    ftp INT NOT NULL DEFAULT 200,
    max_hr INT NOT NULL DEFAULT 190,
    hr_source VARCHAR(16) NOT NULL DEFAULT 'auto',
    hill_feel INT NOT NULL DEFAULT 60,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen DATETIME NULL
  )`,
  `CREATE TABLE IF NOT EXISTS routes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    created_by INT NULL,
    preset VARCHAR(64) NULL UNIQUE,
    distance_m DOUBLE NOT NULL,
    ascent_m DOUBLE NOT NULL DEFAULT 0,
    start_name VARCHAR(255),
    end_name VARCHAR(255),
    points LONGTEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS journeys (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    route_id INT NOT NULL,
    distance_m DOUBLE NOT NULL DEFAULT 0,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME NULL,
    last_ride_at DATETIME NULL,
    UNIQUE KEY uq_user_route (user_id, route_id),
    KEY k_route (route_id)
  )`,
  `CREATE TABLE IF NOT EXISTS rides (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    journey_id INT NULL,
    mode VARCHAR(16) NOT NULL DEFAULT 'sim',
    started_at DATETIME NOT NULL,
    ended_at DATETIME NULL,
    moving_s INT NOT NULL DEFAULT 0,
    distance_m DOUBLE NOT NULL DEFAULT 0,
    energy_j DOUBLE NOT NULL DEFAULT 0,
    ascent_m DOUBLE NOT NULL DEFAULT 0,
    avg_power FLOAT NULL, max_power INT NULL,
    avg_hr FLOAT NULL, max_hr INT NULL,
    avg_cadence FLOAT NULL,
    hr_zones JSON NULL,
    power_zones JSON NULL,
    KEY k_user (user_id, started_at)
  )`,
  `CREATE TABLE IF NOT EXISTS samples (
    ride_id INT NOT NULL,
    t INT NOT NULL,
    power SMALLINT NULL, hr SMALLINT NULL, cadence SMALLINT NULL,
    speed FLOAT NULL, grade FLOAT NULL, dist DOUBLE NULL,
    PRIMARY KEY (ride_id, t)
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    k VARCHAR(64) PRIMARY KEY,
    v TEXT
  )`,
];

async function init(cfg) {
  pool = mysql.createPool({
    host: cfg.host, port: cfg.port || 3306, user: cfg.user, password: cfg.password,
    database: cfg.database, connectionLimit: 8, timezone: 'Z', charset: 'utf8mb4',
  });
  for (const s of SCHEMA) await pool.query(s);
  await pool.query('ALTER TABLE routes ADD COLUMN IF NOT EXISTS stops JSON NULL');
  await pool.query("ALTER TABLE routes ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'ready'");
  await pool.query('ALTER TABLE routes ADD COLUMN IF NOT EXISTS step FLOAT NOT NULL DEFAULT 30');
  await pool.query('ALTER TABLE routes ADD COLUMN IF NOT EXISTS ferries JSON NULL');
  await pool.query('ALTER TABLE routes ADD COLUMN IF NOT EXISTS error TEXT NULL');
  await pool.query('ALTER TABLE routes ADD COLUMN IF NOT EXISTS waypoints JSON NULL');
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS route_name VARCHAR(255) NULL');
  // journeys: distance_m = total covered length, position_m = where the rider is, covered = merged [from,to] segments
  await pool.query('ALTER TABLE journeys ADD COLUMN IF NOT EXISTS position_m DOUBLE NULL');
  await pool.query('ALTER TABLE journeys ADD COLUMN IF NOT EXISTS covered JSON NULL');
  await pool.query("UPDATE journeys SET covered=IF(distance_m>0, JSON_ARRAY(JSON_ARRAY(0, distance_m)), JSON_ARRAY()), position_m=distance_m WHERE covered IS NULL");
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS start_m DOUBLE NULL');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS cast_device JSON NULL');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS map_colors JSON NULL');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin TINYINT NOT NULL DEFAULT 0');
  // bikes: each has a trainer (+ heart rate) on a bridge. bridge_key = the bike's id on that bridge.
  await pool.query(`CREATE TABLE IF NOT EXISTS bikes (
    id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL, bridge_url VARCHAR(255) NULL, bridge_key VARCHAR(40) NOT NULL DEFAULT 'default',
    ant_fe INT NULL, ant_hr INT NULL, ble_trainer VARCHAR(64) NULL, ble_hr VARCHAR(64) NULL, hr_topic VARCHAR(255) NULL, sort INT NOT NULL DEFAULT 0)`);
  await pool.query('ALTER TABLE bikes ADD COLUMN IF NOT EXISTS cadence VARCHAR(80) NULL');   // optional cadence sensor: ant:<type>:<id> | ble:<address>
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS bike_id INT NULL');
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS best_5m FLOAT NULL');
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS best_8m FLOAT NULL');
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS best_20m FLOAT NULL');
  await pool.query('ALTER TABLE rides ADD COLUMN IF NOT EXISTS efforts_done TINYINT NOT NULL DEFAULT 0');
  await pool.query("ALTER TABLE routes ADD COLUMN IF NOT EXISTS profile VARCHAR(16) NOT NULL DEFAULT 'roads'");
  return pool;
}

const q = async (sql, params) => (await pool.query(sql, params))[0];
const one = async (sql, params) => (await q(sql, params))[0] || null;

async function getSetting(k) { const r = await one('SELECT v FROM settings WHERE k=?', [k]); return r ? r.v : null; }
async function setSetting(k, v) { await q('INSERT INTO settings (k,v) VALUES (?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [k, v]); }

module.exports = { init, q, one, getSetting, setSetting, pool: () => pool };
