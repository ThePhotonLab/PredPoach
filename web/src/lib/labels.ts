// Display labels, safe to import from client components.

export type Role = "operator" | "supervisor" | "liaison" | "admin" | "auditor" | "agency_viewer";

export const ROLE_LABEL: Record<Role, string> = {
  operator: "Operator",
  supervisor: "Supervisor",
  liaison: "Liaison",
  admin: "Admin",
  auditor: "Auditor",
  agency_viewer: "Agency viewer",
};

export const FACT_LABEL: Record<string, string> = {
  first_contact: "First contact",
  age_stated: "Age stated",
  meeting_proposed: "Meeting proposed",
  app_switch_requested: "Asked to switch apps",
  deletion_requested: "Asked to delete messages",
  image_requested: "Images requested",
  image_sent: "Image sent",
};

export const TAG_KINDS = [
  "age_stated", "meeting_proposed", "app_switch_requested",
  "deletion_requested", "image_requested", "image_sent",
] as const;

export const STATUS_LABEL: Record<string, string> = {
  open: "Open",
  ready_for_review: "Ready for review",
  handed_off: "Handed off",
  closed: "Closed",
};
