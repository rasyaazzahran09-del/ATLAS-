import type { AtlascodePlugin } from "../src/plugin/types.ts";

const LOGO = [
  " █████╗ █████████╗██╗      █████╗ ███████╗ ██████╗ ██████╗ ██████╗ ███████╗",
  "██╔══██╗╚══██╔══╝██║     ██╔══██╗██╔════╝██╔════╝██╔═══██╗██╔══██╗██╔════╝",
  "███████║   ██║   ██║     ███████║███████╗██║     ██║   ██║██║  ██║█████╗  ",
  "██╔══██║   ██║   ██║     ██╔══██║██╔════╝██║     ██║   ██║██║  ██║██╔══╝  ",
  "██║  ██║   ██║   ███████╗██║  ██║███████║╚██████╗╚██████╔╝██████╔╝███████╗",
  "╚═╝  ╚═╝   ╚═╝   ╚══════╝╚═╝  ╚═╝╚══════╝ ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝",
].join("\n");

const soft = (art: string): string => art.replace(/█/g, "▒");

export default {
  name: "atlascode",
  description: "the atlascode logo behind the chat",
  watermark: (width) => (width >= 60 ? soft(LOGO) : "░ atlascode ░"),
} satisfies AtlascodePlugin;
