import prisma from "../config/prisma.js"

export async function findDr(phone: string) {
    return prisma.doctor.findUnique({
        where: { phone_number: phone }
    });
}