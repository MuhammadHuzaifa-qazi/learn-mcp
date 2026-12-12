const mode = process.argv[2];
if (mode !== "staging" && mode !== "production") throw new Error("Specify staging or production.");
const key = "INVENTORY_" + mode.toUpperCase() + "_HYPERDRIVE_ID";
const configuredId = mode === "staging"
  ? "86f86721ba534eb0b9cecc2fcdea4043"
  : "d17205a02dda49b2a7177915e3f392fd";
const id = process.env[key] || configuredId;
if (!id || !/^[a-f0-9]{32}$/i.test(id) || /^0{20}/.test(id)) {
  throw new Error("Set " + key + " to the Step 21 Hyperdrive ID before deploying.");
}
