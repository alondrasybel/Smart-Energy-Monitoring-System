CREATE TABLE IF NOT EXISTS users (
    id          BIGSERIAL PRIMARY KEY,
    name        VARCHAR(100) NOT NULL,
    email       VARCHAR(255) NOT NULL UNIQUE,
    image_url   TEXT,
    hashing     VARCHAR(255) NOT NULL,
    created     DATE NOT NULL DEFAULT CURRENT_DATE
);

CREATE TABLE IF NOT EXISTS rooms (
    id        BIGSERIAL PRIMARY KEY,
    user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name      VARCHAR(100) NOT NULL,
    created   DATE NOT NULL DEFAULT CURRENT_DATE
);

CREATE TABLE IF NOT EXISTS electronic_devices (
    id           BIGSERIAL PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    room_id      BIGINT REFERENCES rooms(id) ON DELETE SET NULL,
    mac_address  CHAR(17) NOT NULL UNIQUE,
    device_name  VARCHAR(100) NOT NULL,
    device_type  VARCHAR(50),
    status       VARCHAR(10) NOT NULL DEFAULT 'off',
    created      DATE NOT NULL DEFAULT CURRENT_DATE
);

CREATE TABLE IF NOT EXISTS energy_history (
    id          BIGSERIAL PRIMARY KEY,
    device_id   BIGINT NOT NULL REFERENCES electronic_devices(id) ON DELETE CASCADE,
    current     NUMERIC(8,3) NOT NULL,
    power       NUMERIC(10,2) NOT NULL,
    energy      NUMERIC(12,4),
    recorded    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_energy_device_time ON energy_history (device_id, recorded DESC);
