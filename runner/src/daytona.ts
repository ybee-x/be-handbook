import { Daytona } from "@daytona/sdk";

const apiKey = process.env.DAYTONA_API_KEY;
if (!apiKey) {
  throw new Error("DAYTONA_API_KEY is required by the runner service.");
}

export const daytona = new Daytona({ apiKey });
