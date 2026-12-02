# For a version App Review sent back ("Unresolved Issues"): attaches the build named
# in BUILD to the version being edited and sends the same review submission back to
# App Review. With STEP=look it only prints what is there, and what App Review wrote if
# the key may read it, and changes nothing; with STEP=build it attaches the build and
# stops; with STEP=resubmit it does both; STEP=cancel takes a waiting submission back.
require 'spaceship'

Spaceship::ConnectAPI.token = Spaceship::ConnectAPI::Token.create(
  key_id: ENV.fetch('KEY_ID'), issuer_id: ENV.fetch('ISSUER'), key: ENV.fetch('KEY')
)
step = ENV.fetch('STEP', 'look')
number = ENV.fetch('BUILD', '').strip
app = Spaceship::ConnectAPI::App.find(ENV.fetch('BUNDLE'))
abort "No app with bundle id #{ENV['BUNDLE']}" unless app
api = Spaceship::ConnectAPI.client.tunes_request_client

version = app.get_edit_app_store_version(platform: Spaceship::ConnectAPI::Platform::IOS)
abort 'No version is open for editing.' unless version
attached = version.get_build
puts "Version #{version.version_string}  #{version.app_store_state}  build attached: #{attached ? attached.version : 'none'}"

subs = api.get("v1/apps/#{app.id}/reviewSubmissions", { 'filter[platform]' => 'IOS', 'include' => 'items', 'limit' => 20 }).body
items = (subs['included'] || []).select { |i| i['type'] == 'reviewSubmissionItems' }
open_sub = nil
(subs['data'] || []).each do |s|
  ids = ((s.dig('relationships', 'items', 'data')) || []).map { |d| d['id'] }
  states = items.select { |i| ids.include?(i['id']) }.map { |i| "#{i['id'][0, 8]}:#{i.dig('attributes', 'state')}" }
  puts "Submission #{s['id']}  #{s.dig('attributes', 'state')}  submitted #{s.dig('attributes', 'submittedDate')}  items #{states.join(' ')}"
  open_sub ||= { id: s['id'], items: ids } if s.dig('attributes', 'state') == 'UNRESOLVED_ISSUES'
end

if step == 'look'
  # What App Review wrote: each submission's messages, oldest first, with the guideline
  # named. Only reads. Apple may refuse these to an API key; then this says so and stops.
  begin
    (subs['data'] || []).each do |s|
      threads = api.get('v1/resolutionCenterThreads', { 'filter[reviewSubmission]' => s['id'] }).body['data'] || []
      threads.each do |t|
        msgs = api.get("v1/resolutionCenterThreads/#{t['id']}/resolutionCenterMessages", { 'include' => 'rejections,fromActor', 'limit' => 50 }).body
        (msgs['data'] || []).sort_by { |m| m.dig('attributes', 'createdDate').to_s }.each do |m|
          text = m.dig('attributes', 'messageBody').to_s.gsub(%r{<br\s*/?>|</p>|</li>}i, "\n").gsub(/<[^>]+>/, '')
                  .gsub('&nbsp;', ' ').gsub('&amp;', '&').gsub('&#39;', "'").gsub('&quot;', '"')
          puts "--- message #{m.dig('attributes', 'createdDate')} on #{s['id'][0, 8]}"
          puts text.strip
        end
        rej = api.get('v1/reviewRejections', { 'filter[resolutionCenterMessage.resolutionCenterThread]' => t['id'], 'include' => 'rejectionReasons' }).body rescue nil
        ((rej && rej['included']) || []).each { |r| puts "--- reason #{r.dig('attributes', 'reasonSection')} #{r.dig('attributes', 'reasonDescription')} (#{r.dig('attributes', 'reasonCode')})" }
      end
    end
  rescue StandardError => e
    # The messages are then read in App Store Connect, under App Review.
    puts "App Review messages cannot be read with this key (#{e.class})."
  end
  exit 0
end

# STEP=cancel takes a submission that is waiting for review back out of the queue,
# so its build, words and screenshots can be changed. Nothing else is touched.
if step == 'cancel'
  waiting = (subs['data'] || []).find { |s| s.dig('attributes', 'state') == 'WAITING_FOR_REVIEW' }
  abort 'No submission is waiting for review.' unless waiting
  api.patch("v1/reviewSubmissions/#{waiting['id']}", { data: { type: 'reviewSubmissions', id: waiting['id'], attributes: { canceled: true } } })
  after = api.get("v1/reviewSubmissions/#{waiting['id']}").body
  puts "Submission #{waiting['id']} is now #{after.dig('data', 'attributes', 'state')}."
  exit 0
end

abort 'Give the build number.' if number.empty?
build = app.get_builds(filter: { version: number }, sort: '-uploadedDate', limit: 5).first
abort "No build #{number}." unless build
abort "Build #{number} is #{build.processing_state}, not ready." unless build.processing_state == 'VALID'
if attached.nil? || attached.id != build.id
  version.select_build(build_id: build.id)
  puts "Attached build #{build.version}."
else
  puts "Build #{build.version} was already attached."
end
exit 0 if step == 'build'

abort 'No submission is waiting on unresolved issues.' unless open_sub
open_sub[:items].each do |id|
  api.patch("v1/reviewSubmissionItems/#{id}", { data: { type: 'reviewSubmissionItems', id: id, attributes: { resolved: true } } })
  puts "Item #{id[0, 8]} marked resolved."
end
api.patch("v1/reviewSubmissions/#{open_sub[:id]}", { data: { type: 'reviewSubmissions', id: open_sub[:id], attributes: { submitted: true } } })
after = api.get("v1/reviewSubmissions/#{open_sub[:id]}").body
puts "Submission #{open_sub[:id]} is now #{after.dig('data', 'attributes', 'state')}."
