import { prisma } from "../config/prisma.js";

export async function GenerateBookingToken(doctorId: string, bookingDate?: string, bookingTime?: string): Promise<number> {
    const where: { doctor_id: string; booking_date?: string; booking_time?: string } = {
        doctor_id: String(doctorId),
    };
    if (bookingDate && bookingTime) {
        where.booking_date = String(bookingDate);
        where.booking_time = String(bookingTime);
    }

    const latestToken = await prisma.bookings.findFirst({
        where,
        orderBy: { token_number: "desc" },
    });

    if (!latestToken || typeof latestToken.token_number !== "number") {
        return 1;
    }

    return latestToken.token_number + 1;
}
