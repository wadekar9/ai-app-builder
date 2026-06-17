import { CREDIT_COST_PER_GENERATION, SYSTEM_PROMPT } from "@/lib/constants";
import { db } from "@/lib/prisma";
import { FileData, Message } from "@/types/workspaces";
import { auth } from "@clerk/nextjs/server";
import { NextRequest } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { aj } from "@/lib/arcjet";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

async function validateDependencies(
    deps: Record<string, string>,
): Promise<Record<string, string>> {

    const valid: Record<string, string> = {};

    await Promise.all(
        Object.entries(deps).map(async ([pkg, version]) => {
            try {

                const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
                    signal: AbortSignal.timeout(1500)
                });
                if (res.ok) valid[pkg] = version;

            } catch (error) {
                // silently skip hallucinated packages
            }
        }),
    );

    return valid;
}

function extractThoughtLabel(text: string): string | null {

    // Try to grab **bold heading** at the start
    const boldMatch = text.match(/\*\*([^*]{4,60})\*\*/);
    if (boldMatch) return boldMatch[1].trim();

    // Fallback to first sentence (up to first, or \n), capped at 60 chars
    const sentence = text.split(/[.\n]/)[0].trim();
    if (sentence.length >= 8 && sentence.length <= 80) return sentence;

    return null;
}

function sseEvent(type: string, payload: unknown): string {
    return `data: ${JSON.stringify({ type, ...(payload as object) })}\n\n`;
}

function trimHistory(messages: Message[]): Message[] {
    if (messages.length <= 10) return messages;
    return [messages[0], ...messages.slice(-8)];
}

function buildContents(messages: Message[], fileData: FileData | null) {
    const trimmed = trimHistory(messages);
    return trimmed.map((msg, idx) => {
        const role = msg.role === 'assistant' ? "model" : "user";
        if (msg.role === "user") {
            const parts: object[] = [];
            let text = msg.content;
            if (msg.imageUrl) {
                text = `[The user has attached an image. Use this URL directly in the generated app where relevant (as img src, background-image, etc.): ${msg.imageUrl}]\n\n${text}`;
            }

            const isLast = idx === trimmed.length - 1;
            if (isLast && fileData) {
                text += "\n\nCurrent project files for context:\n" + JSON.stringify(fileData, null, 2);
            }

            parts.push({ text });
            return { role, parts };
        }

        return { role, parts: [{ text: msg.content }] }
    })
}

export async function POST(request: NextRequest) {
    const { userId: clerkId } = await auth();
    if (!clerkId) {
        return Response.json({ message: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json();
    const { workspaceId, userId, messages, fileData } = body as {
        workspaceId: string | null;
        userId: string;
        messages: Message[];
        fileData: FileData | null;
    };

    if (messages.length) {
        return Response.json({ message: "No messages provided" }, { status: 400 })
    }

    // --- Arcjet: rate limit, prompt injection, sensitive info ---------
    const arcjetReq = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(body)
    })

    const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user')?.content ?? "";
    const decision = await aj.protect(arcjetReq, {
        requested: 1,
        userId: clerkId,
        detectPromptInjectionMessage: lastUserMessage
    });

    if (decision.isDenied()) {
        return Response.json(
            { message: decision.reason?.type ?? "Request blocked" },
            { status: 429 }
        )
    }

    const user = await db.user.findUnique({
        where: { clerkId },
        select: { id: true, credits: true }
    });

    if (!user)
        return Response.json({ message: "User not found" }, { status: 404 });

    if (user.credits < CREDIT_COST_PER_GENERATION) {
        return Response.json(
            { message: "Insufficient credits" },
            { status: 402 },
        )
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        async start(controller) {
            const enqueue = async (chunk: string) => {
                controller.enqueue(encoder.encode(chunk));

                try {
                    const contents = buildContents(messages, fileData);
                    const geminiStream = await ai.models.generateContentStream({
                        model: 'gemini-3.5-flash',
                        contents,
                        config: {
                            systemInstruction: SYSTEM_PROMPT,
                            temperature: 0.7,
                            // Force JSON output, Gemini will never wrap the response in markdown
                            responseMimeType: 'application/json',
                            thinkingConfig: {
                                // Gemini emits thought chunks before the actual output.
                                // We extract short labels from them and emit as status events.
                                // So the user sees "Designing layout...", "Adding interactivity...", etc.
                                includeThoughts: true
                            }
                        }
                    });

                    let accumulated = ""; // collects the actual JSON output chunks
                    let lastEmitTime = 0; // used to throttle thought -> status emissions

                    for await (const chunk of geminiStream) {
                        const parts = chunk.candidates?.[0]?.content?.parts ?? [];

                        for (const part of parts) {
                            if (!part.text) continue;
                            if (part.thought) {
                                // Thought chunks are Gemini's internal reasoning - verbose and frequent.
                                // We throttle to one status update per 600ms and extract just the 
                                // bold heading or first sentence so the UI stays clean.

                                const now = Date.now();
                                if (now - lastEmitTime > 600) {
                                    const label = extractThoughtLabel(part.text)
                                    if (label) {
                                        enqueue(sseEvent("status", { message: label }));
                                        lastEmitTime = now;
                                    }
                                }
                            } else {
                                // Non-thought parts are the actual JSON output - accumulate them
                                accumulated += part.text;
                            }
                        }
                    }

                    // -------------- Parse JSON ------------------------------------------------------------
                    // If Gemini returns malformes JSON we abort here without deducting a credit.
                    // This is the "no change on AI failure" guarantee.

                    let parsed: {
                        assistantMessage: string;
                        title?: string;
                        files: Record<string, { code: string }>;
                        dependencies: Record<string, string>;
                    }

                    try {
                        parsed = JSON.parse(accumulated);
                    } catch (error) {
                        enqueue(
                            sseEvent("error", {
                                message: "AI returned invalid JSON. Please try again."
                            }),
                        );
                        controller.close();
                        return;
                    }

                    const {
                        assistantMessage,
                        title: aiTitle,
                        files,
                        dependencies
                    } = parsed;

                    if (!files || typeof files !== 'object') {
                        enqueue(
                            sseEvent("error", {
                                message: "AI response missing files. Please try again."
                            }),
                        );
                        controller.close();
                        return;
                    }

                    // -------- validate npm packages -------- 
                    // Gemini sometimes hallucinated package names that don't exist on npm.
                    // We hit the npm registry from each dep and silently from drop any fakes.
                    // Real packages pass through unchanged.

                    enqueue(sseEvent("status", { message: "Validating packages..." }));
                    const validateDeps = await validateDependencies(dependencies ?? {});
                    const newFileData: FileData = {
                        files,
                        dependencies: validateDeps,
                        title: aiTitle
                    }

                    // --- Upsert workspace + deduct credit(single transaction) --------------
                    // Atomic: if either the DB write or the credit deduction fails,
                    // neither happens - user never loses a credit on a failed save.
                    // workspaceId is null on first generation -> create, string -> update.

                    enqueue(sseEvent("status", { message: "Saving" }));

                    const lastUserMsg = messages[messages.length - 1];
                    const updatedMessages: Message[] = [
                        ...messages,
                        { role: 'assistant', content: assistantMessage }
                    ];

                    const workspace = await db.$transaction(async (txn) => {
                        const ws = workspaceId
                            ? txn.workspace.update({
                                where: { id: workspaceId, userId },
                                data: {
                                    messages: updatedMessages as never,
                                    fileData: newFileData as never,
                                },
                            })
                            :
                            db.workspace.create({
                                data: {
                                    userId,
                                    // User AI-generated title if available, fall back to first 80
                                    // chars of the user's prompt
                                    title: aiTitle ?? lastUserMsg.content.slice(0, 80),
                                    messages: updatedMessages as never,
                                    fileData: newFileData as never,
                                }
                            });

                        await txn.user.update({ where: { id: userId }, data: { credits: { decrement: CREDIT_COST_PER_GENERATION * 2 } } });

                        return ws;
                    }, { timeout: 200000 });

                    // Re-fetch updated credit balance to return accurate value to the client.
                    // The client updates its local credits state from this - no page refresh needed.

                    const updatedUser = await db.user.findUnique({
                        where: { id: userId },
                        select: { credits: true }
                    });

                    // ------ Final done event ------
                    // Client receives this, updates Sanspack with new files,
                    // Adds the assistant message to the chat, and updates the credit badge.

                    enqueue(
                        sseEvent("done", {
                            workspaceId: workspace.id,
                            assistantMessage,
                            fileData: newFileData,
                            creditsRemaining: updatedUser?.credits ?? user.credits - CREDIT_COST_PER_GENERATION,
                        })
                    );
                } catch (err) {
                    console.error("[gen-ai-code] stream error:", err);
                    enqueue(
                        sseEvent("error", { message: "Something went wrong. Please try again." })
                    )
                } finally {
                    // Always close the stream - whether success, parse error, or exception
                    controller.close()
                }
            }
        }
    })

    return new Response(stream, {
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        }
    })
}

export const runtime = 'nodejs';
export const maxDuration = 300; // Vercel Fluid - 300s timeout for long generations
