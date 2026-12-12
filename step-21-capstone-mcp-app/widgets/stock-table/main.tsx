import { createRoot } from "react-dom/client";
import { StockTable } from "../shared/screens";
import "../shared/theme.css";

createRoot(document.getElementById("root")!).render(<StockTable />);
