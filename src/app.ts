
import express from "express";
import cors from "cors";
import helmet from "helmet";

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json({
	verify: (req, _res, buffer) => {
		const url = (req as typeof req & { originalUrl?: string }).originalUrl ?? req.url ?? "";
		if (/^\/webhooks\/(whatsapp|razorpay)(\/|\?|$)/.test(url)) {
			(req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
		}
	},
}));
app.use(express.urlencoded({ extended: true }));

export default app;
