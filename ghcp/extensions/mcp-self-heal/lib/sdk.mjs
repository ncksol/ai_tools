import { fileURLToPath } from "node:url";

const selfPath = fileURLToPath(import.meta.url);

function isMissingPackage(err, pkgName) {
    return (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        String(err.message).includes(`Cannot find package '${pkgName}' imported from ${selfPath}`)
    );
}

// Fall back only when the first SDK package is absent; real load errors must surface.
export async function loadSdk() {
    try {
        return await import("@microsoft/copilot-sdk/extension");
    } catch (err) {
        if (!isMissingPackage(err, "@microsoft/copilot-sdk")) throw err;
    }
    try {
        return await import("@github/copilot-sdk/extension");
    } catch (err) {
        if (!isMissingPackage(err, "@github/copilot-sdk")) throw err;
        throw Object.assign(
            new Error(
                "copilot-sdk-missing: neither @microsoft/copilot-sdk nor @github/copilot-sdk is available to this extension",
            ),
            { code: "copilot-sdk-missing" },
        );
    }
}
