import { Router, type IRouter } from "express";
import adminRouter from "./admin";
import healthRouter from "./health";
import publicRouter from "./public";
import tutoringRouter from "./tutoring";
import webhookRouter from "./webhooks";

const router: IRouter = Router();

router.use(healthRouter);
router.use(publicRouter);
router.use(tutoringRouter);
router.use(adminRouter);
router.use(webhookRouter);

export default router;
