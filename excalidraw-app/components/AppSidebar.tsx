import { DefaultSidebar, Sidebar } from "@excalidraw/excalidraw";
import {
  boltIcon,
  gridIcon,
  presentationIcon,
} from "@excalidraw/excalidraw/components/icons";
import { useUIAppState } from "@excalidraw/excalidraw/context/ui-appState";

import { BoardsPanel } from "./Boards";
import { PhysicsPanel } from "./Physics";
import { PresentationPanel } from "./Presentation";

import "./AppSidebar.scss";

// Self-hosted: the Excalidraw+ promo tabs are replaced by saved boards and a
// frame-based presentation mode.
export const AppSidebar = () => {
  const { openSidebar } = useUIAppState();

  return (
    <DefaultSidebar>
      <DefaultSidebar.TabTriggers>
        <Sidebar.TabTrigger
          tab="boards"
          title="Boards"
          style={{ opacity: openSidebar?.tab === "boards" ? 1 : 0.4 }}
        >
          {gridIcon}
        </Sidebar.TabTrigger>
        <Sidebar.TabTrigger
          tab="presentation"
          title="Present"
          style={{ opacity: openSidebar?.tab === "presentation" ? 1 : 0.4 }}
        >
          {presentationIcon}
        </Sidebar.TabTrigger>
        <Sidebar.TabTrigger
          tab="physics"
          title="Physics"
          style={{ opacity: openSidebar?.tab === "physics" ? 1 : 0.4 }}
        >
          {boltIcon}
        </Sidebar.TabTrigger>
      </DefaultSidebar.TabTriggers>
      <Sidebar.Tab tab="boards">
        <BoardsPanel />
      </Sidebar.Tab>
      <Sidebar.Tab tab="presentation">
        <PresentationPanel />
      </Sidebar.Tab>
      <Sidebar.Tab tab="physics">
        <PhysicsPanel />
      </Sidebar.Tab>
    </DefaultSidebar>
  );
};
