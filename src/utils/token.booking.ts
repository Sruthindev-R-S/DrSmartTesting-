import { prisma } from "../config/prisma.js";

export async function GenerateBookingToken(doctorPhone: string, bookingDate?: string, bookingTime?: string): Promise<number> {
    const where: { doctor_phone: string; booking_date?: string; booking_time?: string } = {
        doctor_phone: doctorPhone,
    };
    if (bookingDate && bookingTime) {
        where.booking_date = String(bookingDate);
        where.booking_time = String(bookingTime);
    }

    const existingBookings = await prisma.bookings.count({
        where,
    });

    return existingBookings + 1;
}
