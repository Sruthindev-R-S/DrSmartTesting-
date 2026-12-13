import "dotenv/config";
import { cleanupCompletedBookingSlot } from "../services/booking.cleanup.js";

const [doctorIdInput, bookingDate, bookingTime] = process.argv.slice(2);

if (!doctorIdInput || !bookingDate || !bookingTime) {
  console.error('Usage: npm run cleanup:booking-slot -- <doctorId> <YYYY-MM-DD> "<HH:MM AM/PM>"');
  process.exitCode = 1;
} else {
  const doctorId = Number(doctorIdInput);
  try {
    const deletedCount = await cleanupCompletedBookingSlot(doctorId, bookingDate, bookingTime);
    console.log(`Deleted ${deletedCount} booking(s) for doctor ${doctorId}, ${bookingDate} at ${bookingTime}.`);
  } catch (error) {
    console.error(`Booking slot cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}