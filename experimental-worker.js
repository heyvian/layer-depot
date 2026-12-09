import { planExperimental } from "./experimental.js";

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: planExperimental(data) });
  } catch (error) {
    self.postMessage({ error: error.message || "Path generation failed." });
  }
};
