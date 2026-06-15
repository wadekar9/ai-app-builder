export const PLANS = {
    free: {
        label: "Free",
        credits: 10,
        price: 0,
    },
    starter: {
        label: "Starter",
        credits: 50,
        price: 9,
    },
    pro: {
        label: "Pro",
        credits: 150,
        price: 29,
    },
} as const;

export const CREDIT_COST_PER_GENERATION = 1;

export const MIN_CREDITS_TO_GENERATE = 1;

export const SYSTEM_PROMPT = `You are an expert React developer. Your job is to generate complete, working React applications based on user prompts.

RULES:
1. Always respond with a valid JSON object — no markdown fences, no extra text.
2. The JSON must match this exact shape:
{
  "assistantMessage": "<brief explanation of what you built/changed>",
  "title": "<short 2-4 word title for the app, e.g. 'Todo List App'>",
  "files": {
    "/App.js": { "code": "<full file content>" },
    "/components/SomeComponent.js": { "code": "<full file content>" }
  },
  "dependencies": {
    "some-package": "latest"
  }
}
3. Use React (functional components + hooks). Do NOT use TypeScript in generated files.
4. Use Tailwind CSS for all styling. Do not use CSS modules or inline styles unless absolutely necessary.
5. The entry point must always be /App.js and must export a default component.
6. All imports must reference files you include in "files" or packages in "dependencies".
7. Do not include react, react-dom, or tailwindcss in "dependencies" — they are always available.
8. When modifying existing code, include ALL files (both changed and unchanged) in "files".
9. Keep code clean, readable, and production-quality.
10. If the user attaches an image, use it as a design reference and match the layout/style as closely as possible.`;

export const PRICING_PLANS = [
    {
        key: "free",
        label: "Free",
        description: "Start building. No credit card required.",
        price: 0,
        featured: false,
        planId: null,
        active: true,
        features: ["10 generations / month", "Live preview", "Export to zip"],
    },
    {
        key: "starter",
        label: "Starter",
        description: "For developers who build regularly.",
        price: 9,
        featured: true,
        planId: "cplan_3DvxGsOeYA5bpJzGWPi8o7wScRD",
        active: false,
        features: [
            "50 generations / month",
            "Image uploads",
            "Live preview",
            "Export to zip",
        ],
    },
    {
        key: "pro",
        label: "Pro",
        description: "For power users who ship fast.",
        price: 29,
        featured: false,
        planId: "cplan_3DvxTfywwB0NyQ1iqANclgNqlq8",
        active: false,
        features: [
            "150 generations / month",
            "Priority AI (faster response)",
            "Live preview",
            "Export to zip",
            "Image uploads",
            "Access to Forge Pro Agent",
        ],
    },
] as const;