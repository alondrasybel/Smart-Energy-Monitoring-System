# Smart Energy Monitoring System (SEMS)

**Capstone II – Computer Engineering | Universidad Ana G. Méndez**

## Authors and Mentors

**Authors:** Alondra S. Torres Santiago and Kevin G. Quintero Ramírez  
**Mentors:** Prof. Alcides Alvear and Prof. Daniel Mera

## Project Overview

SEMS is an Internet of Things (IoT) prototype designed to improve awareness of electrical energy consumption and enable remote management of connected appliances. Two ESP32-based smart outlets transmit current readings to a web platform that displays estimated power, energy consumption, electricity costs and historical records.

## Implemented Features

- Current monitoring and estimated power, energy and electricity costs.
- Remote ON/OFF control and connectivity monitoring of multiple devices.
- Device registration using MAC addresses and individual device keys.
- Organization of devices by room.
- Daily, weekly and monthly consumption history.
- User registration, authentication and profile settings.
- Responsive desktop and mobile interface with light and dark appearance options.

## System Architecture

```mermaid
flowchart TD
    A[ESP32 smart outlets] <-->|Wi-Fi / HTTP REST API| B[Node.js / Express backend on Amazon EC2]
    B <--> C[(PostgreSQL)]
    B <--> D[Responsive web interface]
    D <--> E[User]
```

The ESP32 samples the SCT-013 signal through the ADS1115, calculates RMS current and sends telemetry and heartbeat messages. The backend authenticates devices, stores readings, calculates consumption estimates and manages remote commands. Devices poll for relay commands and acknowledge execution. The final deployment hosted the backend, web interface and PostgreSQL on EC2; Amazon RDS was considered during planning but was not used.

## Hardware and Software

| Hardware | Software and infrastructure |
| --- | --- |
| ESP32-WROOM-32 development board | Arduino IDE / ESP32 board package |
| SCT-013 current-output sensor | Adafruit ADS1X15 library |
| ADS1115 ADC | Node.js / Express |
| 5 V relay module | PostgreSQL |
| 33 Ω burden resistor | HTML, CSS and JavaScript |
| Two 10 kΩ resistors and 10 µF capacitor | Amazon EC2 |
| Receptacle, enclosure, fuse holder and wiring | HTTP REST API |

## Repository Structure

```text
SEMS/
├── README.md
├── Presentations/
├── Poster/
├── Source_Code/
│   ├── backend/
│   ├── frontend/
│   ├── database/
│   ├── iot/
│   ├── .env.example
│   └── .gitignore
└── Final_Report/
```

- [Presentations](Presentations/): fourth, fifth and sixth project presentations, documenting successive development stages.
- [Poster](Poster/): final Capstone II poster.
- [Source Code](Source_Code/): backend, web interface, database schema and ESP32 firmware.
- [Final Report](Final_Report/): final technical documentation, design, testing and limitations.

## Installation and Configuration

### 1. Prerequisites

Install Node.js (22 LTS or another compatible supported release), npm, PostgreSQL, Arduino IDE, the ESP32 board package and the Adafruit ADS1X15 library. Extract the source archive so that `Source_Code/backend`, `Source_Code/frontend`, `Source_Code/database` and `Source_Code/iot` are sibling directories.

### 2. PostgreSQL

Using a PostgreSQL administrator account, create a dedicated login role and an empty database owned by that role. For example, in `psql`:

```sql
CREATE ROLE sems LOGIN;
```

```text
\password sems
```

```sql
CREATE DATABASE sems OWNER sems;
```

The core schema defines `users`, `rooms`, `electronic_devices` and `energy_history`. The backend adds device authentication/control fields during startup and uses a `user_sessions` table for session storage.

### 3. Backend

From the repository root:

```bash
cd Source_Code/backend
npm ci
```

Copy `../.env.example` to `.env` in the **backend** directory. On Windows PowerShell use `Copy-Item ../.env.example .env`; on Linux/macOS use `cp ../.env.example .env`.

Configure the file with your own values:

```dotenv
PORT=3000
DB_HOST=localhost
DB_PORT=5432
DB_NAME=sems
DB_USER=sems
DB_PASSWORD=YOUR_DATABASE_PASSWORD
DB_SSL=false
LINE_VOLTAGE=120
SESSION_SECRET=YOUR_RANDOM_SECRET
COST_PER_KWH=0.12
```

Generate a random session secret of at least 32 characters using:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Replace the placeholder with the generated value. Set `COST_PER_KWH` to the applicable electricity rate; 0.12 is the supplied code default, not a verified tariff (the report uses 0.28 as an illustrative rate).

Initialize the database and start the server:

```bash
npm run init-db
npm start
```

Open `http://localhost:3000/login.html` and register an account. The backend serves the frontend directly; no separate frontend build is required.

### 4. ESP32 Firmware and Device Registration

Open the dashboard/relay Arduino sketch under `Source_Code/iot/`. The sketch and its containing folder must have matching names. The supplied archive retains a legacy sketch filename; the intended project name is SEMS.

With the mains supply and relay load disconnected, use USB power for initial configuration and testing. Set `WIFI_SSID`, `WIFI_PASSWORD` and the server host in all four endpoint URLs. Use the server's reachable LAN address for local testing, not `localhost`. Upload the sketch to the ESP32 and open Serial Monitor at 115200 baud to obtain its MAC address.

In the web application, register the device using that MAC address, generate its device key, set `DEVICE_KEY` in the local sketch and upload again. Repeat with a unique MAC address and key for each additional device. Verify heartbeat, telemetry and relay command acknowledgements using low-voltage bench testing only.

The firmware configuration uses GPIO26 for SDA, GPIO27 for SCL, ADS1115 channel A0 and GPIO25 for an active-low relay input. Refer to the final report for the low-voltage schematic. It is not a mains wiring guide.

### 5. Cloud Deployment

The project was demonstrated using Amazon EC2. For a controlled deployment, install the same backend dependencies and PostgreSQL on the server, configure the environment variables, initialize the database and start the backend. Configure the ESP32 endpoints to reach the server. Restrict network access to authorized devices and users. The supplied firmware uses HTTP and is intended for isolated testing; do not expose credentials or device commands over public unencrypted networks. A secure public deployment requires HTTPS, corresponding firmware changes and appropriate access controls.

## Measurement Method

The firmware removes the DC bias from the sampled signal and estimates RMS current using the burden resistance (33 Ω), nominal CT ratio (2000:1) and calibration factor (currently 1). The backend estimates power as `120 × RMS current`, assuming unity power factor. Energy is estimated by integrating power over time; the supplied backend caps each reading interval at 30 seconds. Estimated cost is energy in kWh multiplied by the configured rate.

These values are estimates, not calibrated active-power or billing-grade measurements. Voltage and power factor are not directly measured.

## Testing and Results

The final report documents two integrated smart outlet prototypes demonstrated with a fan and a lamp. The team reported seven successful functional test cases:

| Test | Reported result |
| --- | --- |
| User login | Passed |
| Real-time dashboard | Passed |
| Historical records | Passed |
| Device management | Passed |
| Remote ON/OFF control | Passed |
| Consumption statistics | Passed |
| User settings | Passed |

These are reported project results, not independent verification of this source archive or measurement accuracy.

## Limitations and Safety

- Current measurements are uncalibrated; voltage and power factor are assumed.
- Remote operation requires Wi-Fi and server availability.
- Device provisioning requires manual firmware configuration.
- Scheduling, intelligent optimization and abnormal usage alerts are not implemented in the documented final prototype.
- HTTP communication is unencrypted; security, performance and electrical safety have not been formally validated.
- Relay state during boot/reset is not guaranteed by firmware. This academic prototype is not a certified electrical product. Do not connect mains loads during software setup or bench testing; mains work requires qualified personnel and appropriate protective equipment and enclosure.
- Keep `.env`, Wi-Fi passwords, device keys, private SSH keys and database credentials out of version control. The firmware placeholders must be replaced locally only.

## Future Work

- Automated Wi-Fi and device provisioning.
- Current calibration, voltage sensing and improved energy estimates.
- Intelligent optimization, abnormal usage alerts and scheduling.
- Compact PCB and improved enclosure.
- HTTPS and stronger security controls.
- Electrical safety, reliability and measurement accuracy validation.

## References

See the final report and poster for the complete project references. Key technical documentation: [ESP32](https://www.espressif.com/sites/default/files/documentation/esp32_datasheet_en.pdf), [ADS1115](https://www.ti.com/product/ADS1115), [Node.js](https://nodejs.org/docs/), [Express](https://expressjs.com/), [PostgreSQL](https://www.postgresql.org/docs/) and [Amazon EC2](https://docs.aws.amazon.com/ec2/).
