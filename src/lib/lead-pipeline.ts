export const linkdLeadStages = [
  "New lead",
  "Contacted",
  "Demo scheduled",
  "Demo completed",
  "Trial / evaluation",
  "Onboarding",
  "Won",
  "Lost",
] as const;
export type LinkdLeadStage = (typeof linkdLeadStages)[number];
