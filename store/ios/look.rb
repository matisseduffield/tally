# Prints what App Store Connect holds for the app: its versions and their states, the
# listing's languages with name and subtitle, and the newest builds. Nothing is changed.
require 'spaceship'

Spaceship::ConnectAPI.token = Spaceship::ConnectAPI::Token.create(
  key_id: ENV.fetch('KEY_ID'), issuer_id: ENV.fetch('ISSUER'), key: ENV.fetch('KEY')
)
app = Spaceship::ConnectAPI::App.find(ENV.fetch('BUNDLE'))
abort "No app with bundle id #{ENV['BUNDLE']}" unless app

puts "App: #{app.name} (primary language #{app.primary_locale})"
puts 'Versions:'
app.get_app_store_versions.each do |v|
  puts "  #{v.version_string}  #{v.app_store_state}  #{v.platform}"
  v.get_app_store_version_localizations.each do |l|
    sets = l.get_app_screenshot_sets.map { |s| "#{s.screenshot_display_type}:#{(s.app_screenshots || []).size}" }
    puts "    #{l.locale}  screenshots #{sets.join(' ')}"
  end
end
puts 'Names:'
[[:edit, app.fetch_edit_app_info], [:live, app.fetch_live_app_info]].each do |which, info|
  next unless info
  puts "  #{which} (#{info.app_store_state})"
  info.get_app_info_localizations.each { |l| puts "    #{l.locale}  #{l.name}  |  #{l.subtitle}" }
end
puts 'Builds:'
app.get_builds(sort: '-uploadedDate', limit: 6, includes: 'preReleaseVersion').each do |b|
  puts "  #{b.pre_release_version&.version} (#{b.version})  #{b.processing_state}  #{b.uploaded_date}"
end
