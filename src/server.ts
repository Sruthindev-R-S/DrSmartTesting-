import "dotenv/config";
import app from "./app.js";
import registerRoutes from "./routes/dr.register.js";
import emailVerificationRoutes from "./routes/dr.emailverification.js";
import drLoginRoutes from "./routes/dr.login.js";
import guestBookingRoutes from "./routes/guest.booking.js";
import findDoctorRoutes from "./routes/find.doctor.js";
import userRoutes from "./routes/user.registration.js";
import userLoginRoutes from "./routes/user.login.js";
import userBookingRoutes from "./routes/booking.user.js";
import bookingFindRoutes from "./routes/booking.find.js";
import profileAddRoutes from "./routes/profile.add.js";
import findProfileRoutes from "./routes/find.profile.js";
import whatsappWebhookRoutes from "./routes/whatsapp.webhook.js";
import whatsappSendRoutes from "./routes/whatsapp.send.js";
import whatsappTestRoutes from "./routes/whatsapp.test.js";

const PORT = process.env.PORT || 3000;

app.use("/dr", registerRoutes);
app.use("/dr", emailVerificationRoutes);
app.use("/dr", drLoginRoutes);
//app.use("/guest", guestBookingRoutes);
//app.use("/", findDoctorRoutes);
// app.use("/user", userRoutes);
// app.use("/user", userLoginRoutes);
// app.use("/user", userBookingRoutes);
// app.use("/user", bookingFindRoutes);
// app.use("/user", profileAddRoutes);
// app.use("/user", findProfileRoutes);
app.use("/webhooks/whatsapp", whatsappWebhookRoutes);
app.use("/", whatsappSendRoutes);
app.use("/", whatsappTestRoutes);


app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
