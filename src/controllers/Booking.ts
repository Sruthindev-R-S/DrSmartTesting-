import prisma from "../config/prisma.js";

export async function Book(
    dr_number: string,
    patient_name: string,
    booking_date: string,
    booking_time: string,
    patient_phone: string,
) {
    return prisma.$transaction(async (transaction) => {
        const previousBooking = await transaction.bookings.findFirst({
            where: {
                doctor_phone: dr_number,
                booking_date,
                booking_time,
            },
            orderBy: { id: "desc" },
        });

        let bookingLimit: number;

        if (previousBooking) {
            bookingLimit = previousBooking.limit - 1;
            if (bookingLimit <= 0) {
                throw new Error("No booking slots available");
            }
        } else {
            const doctor = await transaction.doctor.findUnique({
                where: { phone_number: dr_number },
                select: { count: true },
            });

            if (!doctor) {
                throw new Error("Doctor not found");
            }

            bookingLimit = doctor.count;
            if (bookingLimit <= 0) {
                throw new Error("No booking slots available");
            }
        }

        return transaction.bookings.create({
            data: {
                patient_name,
                booking_date,
                booking_time,
                patient_phone,
                doctor_phone: dr_number,
                limit: bookingLimit,
            },
        });
    }, { isolationLevel: "Serializable" });
}