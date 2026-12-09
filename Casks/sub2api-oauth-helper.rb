cask "sub2api-oauth-helper" do
  version "0.1.1"
  sha256 "6b5d25d51b7550802429564eda7b471831a271cd06efa005e17feb575ead970b"

  url "https://github.com/Arc928/sub2api-oauth-helper/releases/download/v#{version}/Sub2API.OAuth.Helper-#{version}-arm64-mac.zip"
  name "Sub2API OAuth Helper"
  desc "Local desktop helper for semi-automated OpenAI OAuth login and Sub2API writeback"
  homepage "https://github.com/Arc928/sub2api-oauth-helper"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: :ventura

  app "Sub2API OAuth Helper.app"

  postflight_steps do
    run "/usr/bin/xattr",
        args:         ["-dr", "com.apple.quarantine", "{{appdir}}/Sub2API OAuth Helper.app"],
        must_succeed: false
  end

  zap trash: [
    "~/Library/Application Support/sub2api-oauth-helper",
    "~/Library/Preferences/com.sub2api.oauthhelper.plist",
    "~/Library/Saved Application State/com.sub2api.oauthhelper.savedState",
  ]
end
