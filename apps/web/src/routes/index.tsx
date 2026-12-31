import { createFileRoute } from "@tanstack/react-router";
import { Workbench } from "../workbench";

export const Route = createFileRoute("/")({ component: Workbench });
