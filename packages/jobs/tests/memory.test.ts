import { MemoryJobStore } from "../src/index";
import { describeStore } from "./store-contract";

describeStore("MemoryJobStore", async () => new MemoryJobStore());
