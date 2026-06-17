"use client";

import { FileData, Message, StatusStep, WorkspaceData } from '@/types/workspaces';
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ChatPanel } from './ChatPanel';
import { CodePanel } from './CodePanel';
import { MIN_CREDITS_TO_GENERATE } from '@/lib/constants';
import { toast } from 'sonner';

interface WorkspaceClientProps {
    initialPrompt: string | null;
    userCredits: number;
    userId: string;
    workspace: WorkspaceData | null;
    userPlan: string;
}

function parseMessages(raw: unknown): Message[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter((m): m is Message => typeof m === 'object' && m !== null && 'role' in m && 'content' in m);
}

function parseFileData(raw: unknown): FileData | null {
    if (!raw || typeof raw !== 'object') return null;
    const f = raw as Record<string, unknown>;
    if (!f.files || !f.dependencies) return null;
    return raw as FileData;
}

const WorkspaceClient = ({
    initialPrompt,
    userCredits,
    workspace,
    userId,
    userPlan
}: WorkspaceClientProps) => {

    const [workspaceId, setWorkspaceId] = useState<string | null>(workspace?.id ?? null);
    const [messages, setMessages] = useState<Message[]>(parseMessages(workspace?.messages));
    const [credits, setCredits] = useState(userCredits);

    const [fileData, setFileData] = useState<FileData | null>(parseFileData(workspace?.fileData));
    const [isGenerating, setIsGenerating] = useState<boolean>(false);
    const [isImproving, setIsImproving] = useState<boolean>(false);
    const [statusLog, setStatusLog] = useState<StatusStep[]>([]);

    const messagesRef = useRef<Message[]>(messages);
    useEffect(() => {
        messagesRef.current = messages;
    }, [messages]);

    const fileDataRef = useRef<FileData | null>(fileData);
    useEffect(() => {
        fileDataRef.current = fileData;
    }, [fileData]);

    const workspaceIdRef = useRef<string | null>(workspaceId);
    useEffect(() => {
        workspaceIdRef.current = workspaceId;
    }, [workspaceId]);

    //AbortController refs - used to cancel in-flight streams
    const generateAbortRef = useRef<AbortController | null>(null);
    const improveAbortRef = useRef<AbortController | null>(null);

    const handleFilePatch = useCallback((patches: FileData) => {
        setFileData(patches);
    }, []);

    const pushStep = (label: string) => {
        setStatusLog((prev) => [...prev.map((s, i) => i === prev.length - 1 ? { ...s, status: "done" as const } : s), { label, status: 'running' as const }]);
    }

    const completeSteps = () => {
        setStatusLog((prev) => prev.map((s, idx) => idx === prev.length - 1 ? { ...s, status: "done" as const } : s));
    }

    const handleImprove = useCallback(async (userRequest: string) => {
        if (isGenerating || isImproving) return;
        if (credits < MIN_CREDITS_TO_GENERATE) return;
        if (!workspaceIdRef.current) return;

        const currentFileData = fileDataRef.current;
        if (!currentFileData) return;

        setIsImproving(true);
        setMessages((prev) => [
            ...prev,
            { role: 'user', content: userRequest },
            { role: 'assistant', content: '' }
        ]);

        const abortController = new AbortController();
        improveAbortRef.current = abortController;

        try {

            const response = await fetch("/api/improve", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: abortController.signal,
                body: JSON.stringify({
                    userId,
                    workspaceId: workspaceIdRef.current,
                    userRequest,
                    fileData: currentFileData
                }),
            });

            if (response.status === 403) {
                toast.error("Upgrade to Starter or Pro to use Improve with AI.");
                setMessages((prev) => prev.slice(0, -2));
                return;
            }

            if (response.status === 402) {
                toast.error("Not enough credits.");
                setMessages((prev) => prev.slice(0, -2));
                return;
            }

            if (!response.ok || !response.body) throw new Error("Improve failed.");
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            let accumulatedThinking = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n\n");

                //Example buffer after a few chunks might look like:
                //"data: {...}\n\ndata: {...}\n\ndata: {inc}"
                //After split:
                //["data:{...}", "data: {...}", "data: {inc"]
                buffer = lines.pop() ?? "";

                for (const line of lines) {
                    if (!line.startsWith("data: ")) continue;

                    try {
                        // Strip the "data: " prefix (6 characters) and parse the JSON payload
                        const event = JSON.parse(line.slice(6));

                        if (event.type === "thinking") {
                            // Append to accumulated thinking text and update placeholder
                            accumulatedThinking += event.text;
                            setMessages((prev) => {
                                const updated = [...prev];
                                updated[updated.length - 1] = { role: 'assistant', content: accumulatedThinking };
                                return updated;
                            })
                        } else if (event.type === "file_patch") {
                            // file_patch events are received here but intentionally not applied
                            // to state per-patch. The done event carries the complete final
                            // fileData so per-patch state updates are unnecessary and would 
                            // cause Sandpack to recomplie on every individual file update.
                        } else if (event.type === "done") {
                            setFileData(event.fileData);
                            setCredits(event.creditsRemaining);

                            //Replace thinking text with clean final summary
                            setMessages((prev) => {
                                const updated = [...prev];
                                updated[updated.length - 1] = { role: 'assistant', content: event.summary };
                                return updated;
                            });
                        } else if (event.type === "error") {
                            throw new Error(event.message);
                        }
                    } catch (error) {
                        // skip malformed SSE lines
                    }
                }
            }
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "Improve failed.");
            setMessages((prev) => prev.slice(0, -2));
        } finally {
            setIsImproving(false);
        }

    }, [isImproving, isGenerating, credits, userId]);

    const handleGenerate = useCallback(async (p: string, imageUrl?: string) => {
        if (isGenerating) return;
        if (credits < MIN_CREDITS_TO_GENERATE) return;

        const userMessage: Message = {
            role: 'user',
            content: p,
            ...(imageUrl ? { imageUrl } : {})
        };

        const currentMessages = messagesRef.current;
        const currentWorkspaceId = workspaceIdRef.current;

        setMessages((prev) => [...prev, userMessage]);
        setIsGenerating(true);
        setStatusLog([{ label: "Thinking", status: 'running' }]);

        // create a fresh AbortController for this request
        const abortController = new AbortController();
        generateAbortRef.current = abortController;

        try {
            const response = await fetch('/api/gen-ai-code', {
                method: "POST",
                signal: abortController.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    workspaceId: currentWorkspaceId,
                    userId,
                    messages: [...currentMessages, userMessage],
                    fileData: fileDataRef.current
                })
            });

            if (response.status === 402) {
                toast.error("Not enough credits.");
                setMessages((prev) => prev.slice(0, -1));
                return;
            }

            if (response.status === 429) {
                toast.error("Not enough credits.");
                setMessages((prev) => prev.slice(0, -1));
                return;
            }

            if (!response.ok || !response.body) throw new Error("Generation failed");

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n\n");

                //Example buffer after a few chunks might look like:
                //"data: {...}\n\ndata: {...}\n\ndata: {inc}"
                //After split:
                //["data:{...}", "data: {...}", "data: {inc"]
                buffer = lines.pop() ?? "";

                for (const line of lines) {
                    if (!line.startsWith("data: ")) continue;

                    try {
                        // Strip the "data: " prefix (6 characters) and parse the JSON payload
                        const event = JSON.parse(line.slice(6));

                        if (event.type === "status") {
                            // Gemini thought label - adds a new step to the status log
                            // e.g "Designing layout...", "Adding interactivity..."
                            pushStep(event.message);
                        } else if (event.type === "done") {
                            completeSteps();
                            setWorkspaceId(event.workspaceId);
                            setFileData(event.fileData);
                            setCredits(event.creditsRemaining);
                            setMessages((prev) => [
                                ...prev,
                                { role: 'assistant', content: event.assistantMessage }
                            ]);
                            window.history.replaceState(
                                null,
                                "",
                                `/workspace?id=${event.workspaceId}`,
                            )
                        }
                    } catch (error) {
                        // skip malformed SSE lines
                    }
                }
            }
        } catch (error) {

            if (error instanceof Error && error.name === 'AbortError') {
                setMessages((prev) => prev.slice(0, -1));
                return;
            }

            toast.error(error instanceof Error ? error.message : "Something went wrong.");
            setMessages((prev) => prev.slice(0, -1));
        } finally {
            generateAbortRef.current = null;
            setIsGenerating(false);
            setStatusLog([]);
        }
    }, [credits, isGenerating, userId]);

    const handleStop = useCallback(() => {
        generateAbortRef.current?.abort();
        improveAbortRef.current?.abort();
    }, []);

    return (
        <div className='flex h-[calc(100vh-4rem)] overflow-hidden bg-[#0a0a0a]'>
            <ChatPanel
                messages={messages}
                isGenerating={isGenerating}
                isImproving={isImproving}
                statusLog={statusLog}
                credits={credits}
                initialPrompt={initialPrompt}
                onGenerate={handleGenerate}
                onStop={handleStop}
                userId={userId}
                workspaceId={workspaceId}
                appTitle={fileData?.title ?? workspace?.title ?? null}
            />

            <CodePanel
                fileData={fileData}
                isGenerating={isGenerating}
                statusLog={statusLog}
                isImproving={isImproving}
                isProUser={userPlan === 'pro'}
                appTitle={fileData?.title ?? workspace?.title ?? null}
                onFilePatch={() => console.log("4544")}
                onFixError={(error) => handleGenerate(`There is an error in the preview:\n\n\`\`\`\n${error}\n\`\`\`\n\nPlease fix it.`)}
                onImprove={handleImprove}
            />
        </div>
    )
}

export default WorkspaceClient