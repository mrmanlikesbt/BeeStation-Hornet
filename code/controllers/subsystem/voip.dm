/**
 * The BYOND side of voice chat is pretty simple (1 & 2), everything else is handled by the middleman server.
 *
 * General flow:
 *   1. A player enters voice chat with the verb, a random token is generated for their session, and they
 *      are redirected to the VoIP middleman (e.g: https://voip.beestation13.com/?token=...)
 *
 *   2. The player's microphone is captured using getUserMedia() and sends ~400ms audio chunks to the VoIP middleman which
 *      then writes those chunks to the [tmp/voip] directory.
 *
 *   3. Every SSvoip tick, the [tmp/voip] directory is scanned and any chunks it finds are then queued to play.
 */

#define VOIP_FILES_DIR "tmp/voip/"
#define VOIP_RANGE 7

GLOBAL_DATUM_INIT(voip_talking_appearance, /mutable_appearance, mutable_appearance('icons/mob/talk.dmi', "speaking", CALCULATE_MOB_OVERLAY_LAYER(VOIP_LAYER)))

SUBSYSTEM_DEF(voip)
	name = "Voice Chat"
	ss_flags = SS_NO_INIT
	wait = 1
	runlevels = RUNLEVEL_LOBBY | RUNLEVEL_SETUP | RUNLEVEL_GAME | RUNLEVEL_POSTGAME

	/// token --> /datum/voip_session
	var/list/sessions_by_token = list()
	/// ckey --> /datum/voip_session
	var/list/sessions_by_ckey = list()

	/// The amount of audio chunks we've received with an unknown token associated.
	var/unknown_chunks = 0
	/// The amount of audio chunks we've recieved in total
	var/chunks_total = 0

/datum/controller/subsystem/voip/Recover()
	SSvoip.sessions_by_token = sessions_by_token
	SSvoip.sessions_by_ckey = sessions_by_ckey

/datum/controller/subsystem/voip/stat_entry(msg)
	msg = "Sessions:[length(sessions_by_token)]|Total Chunks:[chunks_total]|Unknown Chunks:[unknown_chunks]"
	return ..()

/datum/controller/subsystem/voip/fire(resumed)
	var/list/files = flist(VOIP_FILES_DIR)
	if(!length(files))
		return

	// File names are timestamped in order to prevent playing chunks out of order
	files = sort_list(files)

	for(var/filename in files)
		// Example file name:
		// <token>_<ip>_<timestamp>.ogg
		if(copytext(filename, -4) != ".ogg")
			continue

		var/path = "[VOIP_FILES_DIR][filename]"
		if(CONFIG_GET(flag/enable_voip))
			var/list/token_origin_and_timestamp = splittext(filename, "_")
			var/token = token_origin_and_timestamp[1]
			var/ip_origin = token_origin_and_timestamp[2]

			var/datum/voip_session/session = sessions_by_token[token]
			if(session)
				session.try_play_chunk(path, ip_origin)
			else
				unknown_chunks++

		chunks_total++
		fdel(path)

		if(MC_TICK_CHECK)
			return

/datum/controller/subsystem/voip/proc/get_session(client/speaker) as /datum/voip_session
	var/datum/voip_session/session = sessions_by_ckey[speaker.ckey]
	if(!session)
		session = new(speaker)
		sessions_by_ckey[speaker.ckey] = session
		sessions_by_token[session.token] = session
	session.speaker = speaker
	return session

/datum/controller/subsystem/voip/proc/end_session(ckey)
	var/datum/voip_session/session = sessions_by_ckey[ckey]
	if(!session)
		return FALSE
	qdel(session)
	return TRUE

/datum/voip_session
	/// The player speaking. Could be null if they disconnect.
	var/client/speaker
	/// Secret the browser page uses to identify itself. Also the filename prefix of its chunks.
	var/token
	/// Each ckey with a VoIP session has their own unique reserved channel in order to properly queue sound chunks.
	var/reserved_channel
	/// We need to remember our speaker's ckey or else our references won't be properly cleared up if our client has disconnected.
	var/stored_ckey
	/// Used to prevent people from sharing links (or at least try).
	var/stored_ip

/datum/voip_session/New(client/speaker)
	src.speaker = speaker
	stored_ckey = speaker.ckey
	stored_ip = speaker.is_localhost() ? "127.0.0.1" : speaker.address // localhost has a null address
	token = rustg_hash_string(RUSTG_HASH_MD5, "[stored_ckey][world.realtime][rustg_csprng_chacha20(RUSTG_RNG_FORMAT_HEX, 32)][REF(src)]")
	reserved_channel = SSsounds.reserve_sound_channel_for_datum(src)

/datum/voip_session/Destroy()
	if(speaker)
		UnregisterSignal(speaker, COMSIG_QDELETING)
		speaker = null
	SSvoip.sessions_by_ckey -= stored_ckey
	SSvoip.sessions_by_token -= token
	return ..()

/datum/voip_session/proc/clear_client_ref(datum/source)
	SIGNAL_HANDLER
	speaker = null

/**
 * Checks if the speaker can actually talk, and if they can, plays their voice.
 */
/datum/voip_session/proc/try_play_chunk(chunk_path, ip_origin)
	if(stored_ip != ip_origin)
		return

	var/mob/speaker_mob = speaker?.mob
	if(!speaker_mob)
		return

	// No being nasty
	if(speaker.player_details.muted & MUTE_VOIP)
		qdel(src)
		return
	// Dead men tell no tales
	if(speaker_mob.stat == DEAD)
		return
	var/turf/source_turf = get_turf(speaker_mob)
	if(!source_turf)
		return

	// Apply speaking overlay
	// No timer means no overlay
	if(!deltimer(speaker_mob.talking_overlay_timer))
		speaker_mob.add_overlay(GLOB.voip_talking_appearance)
	speaker_mob.talking_overlay_timer = addtimer(CALLBACK(speaker_mob, TYPE_PROC_REF(/atom, cut_overlay), GLOB.voip_talking_appearance), 0.5 SECONDS, TIMER_STOPPABLE | TIMER_DELETE_ME)

	// Actually play the audio
	var/list/listeners = get_hearers_in_view(VOIP_RANGE, source_turf) //- speaker_mob
	play_chunk(chunk_path, listeners, source_turf)

/// Actually plays the chunk
/datum/voip_session/proc/play_chunk(chunk_path, list/listeners, turf/source_turf)
	PRIVATE_PROC(TRUE)

	var/chunk
	for(var/mob/listener in listeners)
		if(!listener.client || !listener.can_hear())
			continue

		// Only load it into the rsc if there are actually people to hear us
		chunk ||= fcopy_rsc(chunk_path)

		listener.playsound_local(
			source_turf,
			vol = 100,
			channel = reserved_channel,
			sound_to_use = sound(chunk, repeat = FALSE),
			volume_preference = /datum/preference/numeric/volume/voip,
			wait = TRUE,
		)

/mob/var/talking_overlay_timer = null

AUTH_CLIENT_VERB(join_voip)
	set name = "Connect to Voice Chat"
	set category = "Voice"

	if(player_details.muted & MUTE_VOIP)
		to_chat(src, span_warning("You're muted from voice chat!"))
		return
	if(!mob)
		to_chat(src, span_warning("You are not in control of a mob!"))
		return
	if(mob.stat == DEAD)
		to_chat(src, span_warning("Dead people can't talk!"))
		return
	if(HAS_TRAIT(mob, TRAIT_MUTE))
		to_chat(src, span_warning("Your character is mute!"))
		return
	if(isnull(get_turf(mob)))
		to_chat(src, span_warning("Somehow you're in nullspace."))
		return

	var/datum/voip_session/session = SSvoip.get_session(src)
	var/url = "[CONFIG_GET(string/voip_server)]/?token=[session.token]"
	to_chat(src, span_notice("Opening the voice page in your browser. If nothing opens, go to: [url]"))
	DIRECT_OUTPUT(src, link(url))

AUTH_CLIENT_VERB(leave_voip)
	set name = "Disconnect from Voice Chat"
	set category = "Voice"

	if(SSvoip.end_session(ckey))
		to_chat(src, span_notice("Left voice chat. You can close the browser tab."))
	else
		to_chat(src, span_warning("You aren't connected to voice chat."))

// In case all hell breaks loose
/datum/admins/proc/toggle_global_voip()
	set name = "Toggle Global Voice Chat"
	set category = "Voice"

	var/toggled_config = !CONFIG_GET(flag/enable_voip)
	CONFIG_SET(flag/enable_voip, toggled_config)
	if(toggled_config)
		to_chat(world, span_boldnotice("Voice chat has been enabled."))
		message_admins("[key_name_admin(usr)] has globally enabled voice chat.")
		log_admin("[key_name(usr)] has globally enabled voice chat.")
	else
		to_chat(world, span_boldnotice("Voice chat has been disabled."))
		message_admins("[key_name_admin(usr)] has globally disabled voice chat.")
		log_admin("[key_name(usr)] has globally disabled voice chat.")

// A faster way of muting someone as opposed to navigating the player panel
/datum/admins/proc/mute_voip_player()
	set name = "Mute/Unmute Player"
	set category = "Voice"

	var/list/players_to_mute = list()
	for(var/mob/player as anything in GLOB.player_list)
		players_to_mute["[player.key] / [player]"] = player.ckey
	players_to_mute = sort_list(players_to_mute)

	var/chosen_ckey = players_to_mute[tgui_input_list(usr, "Mute a player from voice chat", "Voice Chat Mute", players_to_mute)]
	if(!chosen_ckey)
		return

	cmd_admin_mute(chosen_ckey, MUTE_VOIP)
	SSvoip.end_session(chosen_ckey)

#undef VOIP_FILES_DIR
#undef VOIP_RANGE
