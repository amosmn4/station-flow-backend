"use strict";
const nodemailer = require("nodemailer");
const { config } = require("../config/env");

async function sendManagerNotice({ email, name }, reset) {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD, SMTP_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_FROM) return "unconfigured";
  const secure = SMTP_SECURE === "true" || SMTP_PORT === "465";
  const transport = nodemailer.createTransport({
    host: SMTP_HOST, port: Number(SMTP_PORT || (secure ? 465 : 587)),
    secure, requireTLS: !secure,
    ...(SMTP_USER ? { auth: { user: SMTP_USER, pass: SMTP_PASSWORD } } : {}),
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
  });
  try {
    await transport.sendMail({
      from: SMTP_FROM, to: email,
      subject: reset ? "Station Flow password reset" : "Your Station Flow account",
      text: [
        `Hello ${name},`,
        reset ? "Your Station Flow password was reset by the business owner." : "Your Station Flow account is ready.",
        `Sign in: ${config.frontendUrl.replace(/\/$/, "")}/login`,
        `Email: ${email}`,
        "The business owner will share your password with you privately.",
      ].join("\n\n"),
    });
    return "sent";
  } catch (error) {
    console.error("Station manager email could not be sent", error.code || "SMTP_ERROR");
    return "failed";
  } finally {
    transport.close();
  }
}

module.exports = { sendManagerNotice };
