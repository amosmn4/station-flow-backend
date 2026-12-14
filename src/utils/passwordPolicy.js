"use strict";

const MIN_LENGTH = 10;
const common = new Set([
  "password", "password1", "password12", "password123", "password1234", "passw0rd", "qwerty", "qwerty123", "qwertyuiop",
  "1234567890", "0987654321", "123456789", "12345678", "11111111", "iloveyou", "welcome", "welcome1", "welcome123",
  "admin", "admin123", "admin1234", "administrator", "letmein", "letmein123", "changeme", "changeme123", "abc123456",
  "abcd1234", "football", "monkey123", "sunshine1", "princess1", "kenya1234", "kenya2024", "kenya2025", "kenya2026",
  "nairobi123", "station123", "stationflow", "station1234", "petrol123", "manager123", "manager1234",
]);

function passwordProblem(password, email = "") {
  if (typeof password !== "string" || password.length < MIN_LENGTH) return `Use at least ${MIN_LENGTH} characters.`;
  if (Buffer.byteLength(password) > 72) return "Use a password of at most 72 bytes.";
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return "Include both letters and numbers.";
  const plain = password.toLowerCase();
  if (common.has(plain) || common.has(plain.replace(/[^a-z0-9]/g, ""))) return "This password is too common. Choose another.";
  const name = String(email).split("@")[0].toLowerCase();
  if (name.length >= 4 && plain.includes(name)) return "Do not use your email name in the password.";
  return null;
}

module.exports = { passwordProblem, MIN_LENGTH };
