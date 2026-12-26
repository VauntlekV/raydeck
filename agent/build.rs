fn main() {
    println!("cargo:rerun-if-env-changed=RAYDECK_AGENT_VERSION");
    println!("cargo:rerun-if-env-changed=RAYDECK_GITHUB_REPO");
}
