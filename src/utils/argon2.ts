import argon2 from "argon2";
import { argon2Config } from "../config/argon2.config.js";

export const hashPassword = async (
  password: string
): Promise<string> => {
  return await argon2.hash(password, argon2Config);
};

export const verifyPassword = async (
  password: string,
  hashedPassword: string
): Promise<boolean> => {
  return await argon2.verify(hashedPassword, password);
};

