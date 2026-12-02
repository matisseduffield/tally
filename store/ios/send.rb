# Sends the listing kept in store/ios (metadata and screenshots) to App Store Connect
# for the version named, making that version if it is not there yet. With MODE=submit
# it also attaches the newest build of that version and submits it for review, to be
# released as soon as it is approved. The key never touches the repository: it comes
# from the workflow's secrets and is written to a temporary file for fastlane.
#
# Screenshots are only touched when store/ios/screenshots holds some. With none there,
# as now, screenshots are skipped outright, so nothing App Store Connect already has is
# deleted or replaced.
# Only the files in store/ios/metadata are sent; anything without a file there, such as
# the review contact and review notes, is left as App Store Connect has it.
require 'json'
require 'tmpdir'

mode = ENV.fetch('MODE')
version = ENV.fetch('VERSION', '').strip
abort 'Give the version the listing is for.' if version.empty?

shots = Dir.glob('store/ios/screenshots/*/*.{png,jpg,jpeg}', File::FNM_CASEFOLD)

Dir.mktmpdir do |dir|
  key = File.join(dir, 'key.json')
  File.write(key, JSON.generate(key_id: ENV.fetch('KEY_ID'), issuer_id: ENV.fetch('ISSUER'), key: ENV.fetch('KEY'), in_house: false))
  # The action is run directly (not the deliver command, which first asks to set itself up).
  args = %W[
    fastlane run upload_to_app_store
    api_key_path:#{key}
    app_identifier:#{ENV.fetch('BUNDLE')}
    app_version:#{version}
    platform:ios
    metadata_path:store/ios/metadata
    skip_binary_upload:true
    force:true
    run_precheck_before_submit:false
    precheck_include_in_app_purchases:false
  ]
  if shots.empty?
    puts 'No screenshots in store/ios/screenshots: leaving the ones in App Store Connect as they are.'
    args << 'skip_screenshots:true'
  else
    puts "Sending #{shots.size} screenshots; they replace those of the same language in App Store Connect."
    args += %w[screenshots_path:store/ios/screenshots overwrite_screenshots:true]
  end
  args += %w[submit_for_review:true automatic_release:true] if mode == 'submit'
  quiet = { 'FASTLANE_SKIP_UPDATE_CHECK' => '1', 'FASTLANE_HIDE_CHANGELOG' => '1', 'FASTLANE_DISABLE_COLORS' => '1', 'CI' => 'true' }
  exit(system(quiet, *args) ? 0 : 1)
end
