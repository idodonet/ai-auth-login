import { ProviderSession, SessionError } from "ai-auth-login";

const session = new ProviderSession({ state: process.env.PROVIDER_STATE });

try {
  const client = await session.createSDK();
  const answer = await client.responses.create({
    model: process.env.MODEL ?? "your-model",
    input: "Hello!",
  });
  console.log(answer.output_text);
} catch (error) {
  if (error instanceof SessionError) console.error(`${error.code}: ${error.message}`);
  else throw error;
} finally {
  await session.close();
}
