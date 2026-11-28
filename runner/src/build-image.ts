import { Daytona } from "@daytona/sdk";
import { fileURLToPath } from "node:url";

const apiKey = process.env.DAYTONA_API_KEY;
if (!apiKey) {
  throw new Error("Set DAYTONA_API_KEY before building the learner image.");
}

const daytona = new Daytona({ apiKey });
const contextPath = fileURLToPath(new URL("../sandbox-image", import.meta.url));

try {
  console.info("Submitting the Backend Handbook learner image build...");
  const image = await daytona.v2.images.buildFromContext(contextPath, {
    name: "backend-handbook-node-stack",
  });

  console.info(`Build submitted: ${image.id}`);
  const ready = await daytona.v2.images.get(image.id, {
    wait: "ready",
    timeoutSeconds: 1_200,
  });

  if (ready.status !== "ready") {
    throw new Error(`Learner image build ended in state: ${ready.status}`);
  }

  console.info("Learner image is ready.");
  console.info(`DAYTONA_IMAGE=${ready.id}`);
} finally {
  await daytona.close();
}
