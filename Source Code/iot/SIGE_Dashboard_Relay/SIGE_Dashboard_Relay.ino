#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_ADS1X15.h>
#include <math.h>

#define ENABLE_WIFI 1
#define ENABLE_HEARTBEAT 1
#define ENABLE_ADS1115 1
#define ENABLE_SENSOR 1
#define ENABLE_TELEMETRY 1
#define ENABLE_RELAY 1
#define ENABLE_RELAY_BOOT_TEST 0

const char* WIFI_SSID = "REPLACE_WITH_WIFI_SSID";
const char* WIFI_PASSWORD = "REPLACE_WITH_WIFI_PASSWORD";
const char* DEVICE_KEY = "REPLACE_WITH_DEVICE_KEY";
const char* HEARTBEAT_URL = "http://REPLACE_WITH_SERVER_HOST:3000/api/device/heartbeat";
const char* READINGS_URL = "http://REPLACE_WITH_SERVER_HOST:3000/api/readings";
const char* CONTROL_URL = "http://REPLACE_WITH_SERVER_HOST:3000/api/device/control";
const char* CONTROL_ACK_URL = "http://REPLACE_WITH_SERVER_HOST:3000/api/device/control/ack";
const unsigned long CONTROL_INTERVAL_MS = 2000;
unsigned long lastControlMs = 0;

const uint8_t SDA_PIN = 26, SCL_PIN = 27, ADS_CHANNEL = 0;
const uint8_t RELAY_PIN = 25;
const uint8_t RELAY_ENERGIZED_LEVEL = LOW;
const uint8_t RELAY_DEENERGIZED_LEVEL = HIGH;

const float BURDEN_OHMS = 33.0f, CT_RATIO = 2000.0f, CAL_FACTOR = 1.0f;
const float NOISE_FLOOR_A = 0.10f;
const unsigned long HEARTBEAT_INTERVAL_MS = 15000;
const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
const unsigned long SENSOR_INTERVAL_MS = 2000;
const unsigned long TELEMETRY_INTERVAL_MS = 10000;
const unsigned long SAMPLE_WINDOW_MS = 400;

Adafruit_ADS1115 ads;
bool adsConnected = false, hasReading = false;
bool relayEnergized = false;
float lastCurrentA = 0;
unsigned long lastHeartbeatMs = 0, lastWifiRetryMs = 0;
unsigned long lastSensorMs = 0, lastTelemetryMs = 0;

void setRelay(bool energized) {
#if ENABLE_RELAY
  digitalWrite(RELAY_PIN, energized ? RELAY_ENERGIZED_LEVEL : RELAY_DEENERGIZED_LEVEL);
  relayEnergized = energized;
  Serial.printf("Relay command: %s (GPIO25=%s)\n", energized ? "ENERGIZED" : "DEENERGIZED", energized ? "LOW" : "HIGH");
#endif
}

void handleSerialRelay() {
#if ENABLE_RELAY
  static char input[12];
  static uint8_t length = 0;
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\r' || ch == '\n') {
      if (length == 0) continue;
      input[length] = '\0';
      String command(input);
      command.trim();
      command.toUpperCase();
      if (command == "ON") setRelay(true);
      else if (command == "OFF") setRelay(false);
      else if (command == "STATUS") Serial.printf("Relay requested state: %s\n", relayEnergized ? "ENERGIZED" : "DEENERGIZED");
      else Serial.println("Unknown command. Use ON, OFF or STATUS.");
      length = 0;
    } else if (length < sizeof(input) - 1) {
      input[length++] = ch;
    } else {
      length = 0;
      Serial.println("Serial command too long");
    }
  }
#endif
}

void detectADS1115() {
#if ENABLE_ADS1115
  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(100000);
  const uint8_t addresses[] = {0x48, 0x49, 0x4A, 0x4B};
  for (uint8_t address : addresses) {
    Serial.printf("Checking 0x%02X\n", address);
    if (ads.begin(address, &Wire)) {
      adsConnected = true;
      ads.setGain(GAIN_ONE);
      ads.setDataRate(RATE_ADS1115_860SPS);
      Serial.printf("ADS1115 detected at 0x%02X\n", address);
      break;
    }
  }
  if (!adsConnected) Serial.println("ADS1115 NOT DETECTED");
#endif
}

void ensureWiFi() {
#if ENABLE_WIFI
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWifiRetryMs < WIFI_RETRY_INTERVAL_MS) return;
  lastWifiRetryMs = millis();
  Serial.println("Attempting Wi-Fi connection...");
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
#endif
}

int authenticatedPost(const char* url, const String& payload) {
  if (WiFi.status() != WL_CONNECTED) return -100;
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(5000);
  if (!http.begin(client, url)) return -101;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", String("Bearer ") + DEVICE_KEY);
  int status = http.POST(payload);
  if (status != 200) {
    if (status < 0) Serial.println(http.errorToString(status));
    else Serial.println(http.getString());
  }
  http.end();
  return status;
}

void sendHeartbeat() {
#if ENABLE_WIFI && ENABLE_HEARTBEAT
  if (WiFi.status() != WL_CONNECTED) return;
  String payload = String("{\"mac_address\":\"") + WiFi.macAddress() + "\"}";
  Serial.printf("Heartbeat HTTP status: %d\n", authenticatedPost(HEARTBEAT_URL, payload));
#endif
}

void readSCT() {
#if ENABLE_ADS1115 && ENABLE_SENSOR
  if (!adsConnected) { hasReading = false; Serial.println("SCT: ADS1115 missing"); return; }
  double sum = 0.0, sumSquares = 0.0;
  uint32_t samples = 0;
  unsigned long start = millis();
  while (millis() - start < SAMPLE_WINDOW_MS) {
    int16_t raw = ads.readADC_SingleEnded(ADS_CHANNEL);
    float volts = ads.computeVolts(raw);
    sum += volts;
    sumSquares += (double)volts * volts;
    samples++;
    delay(1);
  }
  if (samples < 2) { hasReading = false; return; }
  double mean = sum / samples;
  double variance = sumSquares / samples - mean * mean;
  if (variance < 0) variance = 0;
  float rmsV = sqrt(variance);
  float currentA = (rmsV / BURDEN_OHMS) * CT_RATIO * CAL_FACTOR;
  if (!isfinite(currentA) || currentA < 0 || currentA > 100) {
    hasReading = false;
    Serial.println("SCT: invalid reading; telemetry skipped");
    return;
  }
  if (currentA < NOISE_FLOOR_A) currentA = 0;
  lastCurrentA = currentA;
  hasReading = true;
  Serial.printf("SCT diagnostic: samples=%lu DC=%.4f V AC_RMS=%.5f V I_RMS=%.3f A (UNCALIBRATED)\n",
                (unsigned long)samples, mean, rmsV, currentA);
#endif
}

void sendTelemetry() {
#if ENABLE_WIFI && ENABLE_TELEMETRY && ENABLE_SENSOR
  if (!hasReading || !adsConnected || WiFi.status() != WL_CONNECTED) return;
  String payload = String("{\"mac_address\":\"") + WiFi.macAddress() +
                   "\",\"current\":" + String(lastCurrentA, 4) + "}";
  Serial.printf("Readings HTTP status: %d\n", authenticatedPost(READINGS_URL, payload));
#endif
}

void setup() {
  Serial.begin(115200);
  delay(600);
  Serial.println("SIGE - WiFi FIRST, relay AFTER WiFi; dashboard control");
  Serial.println("TEST ONLY: relay contacts COM/NO/NC disconnected; SCT uncalibrated");
  detectADS1115();
#if ENABLE_WIFI
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.println("Connecting WiFi before relay setup...");
  unsigned long wifiStart = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - wifiStart < 15000) {
    delay(250);
  }
  Serial.println(WiFi.status() == WL_CONNECTED ? "WiFi connected" : "WiFi timeout; relay setup continues");
#endif
#if ENABLE_RELAY
  digitalWrite(RELAY_PIN, RELAY_DEENERGIZED_LEVEL);
  pinMode(RELAY_PIN, OUTPUT);
  relayEnergized = false;
  Serial.println("GPIO25 initialized AFTER WiFi attempt");
#endif
  Serial.println("Serial: ON, OFF, STATUS");
}
void pollRelayControl() {
#if ENABLE_WIFI && ENABLE_RELAY
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClient client;
  HTTPClient http;
  String url = String(CONTROL_URL) + "?mac_address=" + WiFi.macAddress();
  http.setTimeout(2000);
  if (!http.begin(client, url)) return;
  http.addHeader("Authorization", String("Bearer ") + DEVICE_KEY);
  int code = http.GET();
  String body = code == 200 ? http.getString() : "";
  http.end();
  if (code != 200) { Serial.printf("Control poll HTTP: %d\n", code); return; }
  bool desiredOn;
  if (body.indexOf("\"desired\":\"on\"") >= 0) desiredOn = true;
  else if (body.indexOf("\"desired\":\"off\"") >= 0) desiredOn = false;
  else { Serial.println("Invalid control response"); return; }
  setRelay(desiredOn);
  String payload = String("{\"mac_address\":\"") + WiFi.macAddress() +
                   "\",\"status\":\"" + (desiredOn ? "on" : "off") + "\"}";
  Serial.printf("Control ACK HTTP: %d\n", authenticatedPost(CONTROL_ACK_URL, payload));
#endif
}

void loop() {
  handleSerialRelay();
  if (millis() - lastControlMs >= CONTROL_INTERVAL_MS) {
    lastControlMs = millis();
    pollRelayControl();
  }
#if ENABLE_WIFI
  static bool wifiWasConnected = false;
  bool wifiConnected = WiFi.status() == WL_CONNECTED;
  if (wifiConnected && !wifiWasConnected) {
    Serial.println("Wi-Fi connected");
    Serial.println(WiFi.localIP());
    Serial.print("MAC: "); Serial.println(WiFi.macAddress());
    lastHeartbeatMs = millis() - HEARTBEAT_INTERVAL_MS;
    lastTelemetryMs = millis() - TELEMETRY_INTERVAL_MS;
  } else if (!wifiConnected && wifiWasConnected) Serial.println("Wi-Fi disconnected");
  wifiWasConnected = wifiConnected;
  ensureWiFi();
#endif
#if ENABLE_HEARTBEAT
  if (millis() - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = millis(); sendHeartbeat();
  }
#endif
#if ENABLE_SENSOR
  if (millis() - lastSensorMs >= SENSOR_INTERVAL_MS) {
    lastSensorMs = millis(); readSCT();
  }
#endif
#if ENABLE_TELEMETRY
  if (millis() - lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryMs = millis(); sendTelemetry();
  }
#endif
  delay(10);
}
