import { z } from "zod";
import * as VAPI from "vapi";

import {
  asyncFind,
  Duration,
  enforce,
  enforce_eq,
  enforce_nonnull,
} from "vscript";
import assert from "assert";
import { audio_ref, range, video_ref } from "vutil";
import { allocate_rtp_resource, allocate_video_receiver } from "./core/rtp-allocation.js";
import { ProcessingChainConfig, refine_config } from "./zod_types.js";
import { lock_to_genlock } from "vutil/rtp_receiver.js";
import { shorten_label, unique_by, unique_by_n } from "./utils.js";
import { StepProgressReporter } from "./progress.js";

async function prepare_madi_ins(
  madi_ins: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  const is_reconfig = await is_reconfigurable_io_board(vm);
  for (const conf of madi_ins) {
    if (is_reconfig) {
      await vm.i_o_module?.configuration
        .row(conf.source_id)
        .direction.write("Input");
    }
    await vm.i_o_module?.input.row(conf.source_id).mode.command.write("MADI");
    await vm.i_o_module?.input.row(conf.source_id).audio_timing.command.write({
      variant: "SynchronousOrSyntonous",
      value: { frequency: "F48000", genlock: vm.genlock!.instances.row(0) },
    });
  }
}
async function prepare_madi_outs(
  madi_outs: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  const is_reconfig = await is_reconfigurable_io_board(vm);
  for (const conf of madi_outs) {
    if (is_reconfig) {
      await vm.i_o_module?.configuration
        .row(conf.output_id)
        .direction.write("Output");
    }
    await vm.i_o_module?.output.row(conf.output_id).mode.command.write("MADI");
  }
}

async function is_reconfigurable_io_board(vm: VAPI.AT1130.Root) {
  const board_type = await vm.system.io_board.info.type.read();
  return board_type != null && reconfigurable_bnc_capacity(board_type) != null;
}

function reconfigurable_bnc_capacity(board_type: VAPI.System.IOBoard) {
  switch (board_type) {
    case "IO_BNC_2_2_16bidi":
    case "IO_BNC_16bidi":
    case "IO_BNC_16bidi_GD32":
      return 16;
    case "IO_MSC_v2":
    case "IO_MSC_v2_GD32":
      return 10;
    default:
      return null;
  }
}

function sorted_numbers(values: Set<number>) {
  return Array.from(values).sort((a, b) => a - b);
}

async function validate_physical_io_capacity(
  config: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  const board_type = await vm.system.io_board.info.type.read();
  if (!board_type) {
    return;
  }

  const bnc_capacity = reconfigurable_bnc_capacity(board_type);
  if (bnc_capacity == null) {
    return;
  }

  const physical_inputs = new Set(
    config
      .filter((c) => c.source_type === "SDI" || c.source_type === "MADI")
      .map((c) => c.source_id),
  );
  const physical_outputs = new Set(
    config
      .filter((c) => c.output_type === "SDI" || c.output_type === "MADI")
      .map((c) => c.output_id),
  );
  const shared_connectors = sorted_numbers(
    new Set(
      Array.from(physical_inputs).filter((id) => physical_outputs.has(id)),
    ),
  );
  const all_connectors = new Set([...physical_inputs, ...physical_outputs]);
  const highest_connector = Math.max(-1, ...all_connectors);

  if (shared_connectors.length > 0) {
    throw new Error(
      `Workbook is incompatible with rear-plate ${board_type}: bidirectional BNC connector(s) ${shared_connectors.join(
        ", ",
      )} are requested as both SDI/MADI inputs and SDI/MADI outputs.`,
    );
  }
  if (all_connectors.size > bnc_capacity || highest_connector >= bnc_capacity) {
    throw new Error(
      `Workbook is incompatible with rear-plate ${board_type}: it requests ${all_connectors.size} distinct SDI/MADI connector(s) up to index ${highest_connector}, but this rear-plate has ${bnc_capacity} configurable BNC connector(s).`,
    );
  }
}

async function prepare_sdi_outs(
  sdi_outs: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  const is_reconfig = await is_reconfigurable_io_board(vm);
  for (const conf of sdi_outs) {
    if (is_reconfig) {
      await vm.i_o_module?.configuration
        .row(conf.output_id)
        .direction.write("Output");
    }
    await vm.i_o_module?.output.row(conf.output_id).mode.command.write("SDI");
  }
}

async function prepare_sdi_ins(
  sdi_ins: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  const is_reconfig = await is_reconfigurable_io_board(vm);
  const framesync_modes = new Map<number, VAPI.Definitions.DelayMode>();
  for (const conf of sdi_ins) {
    if (conf.flow_type === "Video" && conf.framesync_mode != null) {
      framesync_modes.set(conf.source_id, conf.framesync_mode);
    }
  }
  for (const conf of sdi_ins.filter(unique_by("source_id"))) {
    if (is_reconfig) {
      await vm.i_o_module?.configuration
        .row(conf.source_id)
        .direction.write("Input");
    }
    const input = vm.i_o_module?.input.row(conf.source_id);
    await input?.mode.command.write("SDI");
    const framesync_mode = framesync_modes.get(conf.source_id);
    if (framesync_mode !== undefined) {
      await input?.sdi.framesync.write({
        variant: "Enabled",
        value: {
          t_src: vm.genlock!.instances.row(0).backend.output,
          audio_deembedder_position: "AfterFrameSync",
          mode: framesync_mode,
        },
      });
    }
  }
}

async function prepare_audio_players(
  audio_players: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  for (const conf of audio_players) {
    const player = await vm.re_play?.audio.players.create_row({
      index: conf.source_id,
      allow_reuse_row: true,
    });
    if (!(await player?.capabilities.capacity.status.read())) {
      await player?.capabilities.capacity.command.write({
        variant: "Time",
        value: { time: new Duration(5, "s") },
      });
    }
    await player?.row_name.command.write(shorten_label(conf.name));
  }
}

async function prepare_video_players(
  video_players: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  for (const conf of video_players) {
    const player = await vm.re_play?.video.players.create_row({
      allow_reuse_row: true,
      index: conf.source_id,
    });
    await player?.capabilities.command.write({
      capacity: { variant: "Frames", value: { frames: 10 } },
      input_caliber: {
        add_blanking: false,
        constraints: {
          variant: "Bandwidth",
          value: {
            max_bandwidth: ["6G", "12G"].includes(conf.video_format ?? "null")
              ? "b12_0Gb"
              : "b3_0Gb",
          },
        },
      },
    });
    console.log(
      `${player?.raw.kwl} has capabilities: ${JSON.stringify(
        await player?.capabilities.status.read(),
      )}`,
    );
    await player?.row_name.command.write(shorten_label(conf.name));
  }
}
async function prepare_video_tx(
  rtp_video_outs: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  for (const conf of rtp_video_outs) {
    const tx = await allocate_rtp_resource(
      () => vm.r_t_p_transmitter?.video_transmitters.create_row({ allow_reuse_row: true, index: conf.output_id }),
      "video transmitter", conf.output_id, `PROC "${conf.name}" (output_id ${conf.output_id})`,
      "Check that output_id matches a TX video ID. Audio IDs are separate.",
      vm.r_t_p_transmitter?.runtime_constants?.num_videotransmitters,
    );
    const maybe_session = await tx.generic.hosting_session.status.read();
    if (maybe_session) {
      await maybe_session.active.command.write(false);
    }
    function get_bandwidth(): VAPI.Definitions.Bandwidth {
      switch (conf.video_format) {
        case "1.5G":
          return "b1_5Gb";
        case "3G":
          return "b3_0Gb";
        case "6G":
          return "b6_0Gb" as any;
        case "12G":
          return "b12_0Gb";
      }
      return "b3_0Gb";
    }
    try {
      await tx.constraints.max_bandwidth.command.write(get_bandwidth());
    } catch (e) {
      console.log(e);
      await tx.constraints.max_bandwidth.command.write("b1_5Gb");
    }
    // await tx.row_name.command.write(conf.name.substring(0, 32));
    if (maybe_session) {
      vm.raw.write_unchecked(
        { kwl: maybe_session.raw.kwl, kw: "active_command" },
        true,
      );
    }
  }
}
async function prepare_audio_tx(
  rtp_audio_outs: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  for (const conf of rtp_audio_outs) {
    await allocate_rtp_resource(
      () => vm.r_t_p_transmitter?.audio_transmitters.create_row({ allow_reuse_row: true, index: conf.output_id }),
      "audio transmitter", conf.output_id, `PROC "${conf.name}" (output_id ${conf.output_id})`,
      "Check that output_id matches a TX audio ID. Video IDs are separate.",
      vm.r_t_p_transmitter?.runtime_constants?.num_audiotransmitters,
    );
  }
}

async function prepare_video_rx(
  rtp_video_ins: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  if (rtp_video_ins.length > 8) {
    await vm.r_t_p_receiver?.settings.buffer_sizes.command.write({
      ...(await vm.r_t_p_receiver.settings.buffer_sizes.status.read()),
      for_2110_20_uhd_singlelink: "UpTo48MB",
    });
  }
  for (const conf of rtp_video_ins) {
    const rx = await allocate_video_receiver(
      vm,
      conf.source_id,
      `PROC "${conf.name}" (source_id ${conf.source_id})`,
      "Check that source_id matches an RX video ID. Audio IDs are separate.",
    );
    await rx.generic.initiate_readout_on.command.write("FirstStreamPresent");
    if (await rx.media_specific.capabilities.status.read()) continue;
    await rx.media_specific.capabilities.command
      .write({
        read_speed: lock_to_genlock(rx),
        supports_clean_switching: true,
        jpeg_xs_caliber: null,
        st2042_2_caliber: null,
        supports_2022_6: true,
        st2110_20_caliber: "ST2110_upto_3G",
        supports_2110_40: true,
        supports_uhd_sample_interleaved: false,
      });
    // await rx.row_name.command.write(shorten_label(conf.name));
  }
}

async function prepare_audio_rx(
  rtp_audio_ins: z.infer<typeof ProcessingChainConfig>[],
  vm: VAPI.AT1130.Root,
) {
  for (const conf of rtp_audio_ins) {
    const rx = await allocate_rtp_resource(
      () => vm.r_t_p_receiver?.audio_receivers.create_row({ allow_reuse_row: true, index: conf.source_id }),
      "audio receiver", conf.source_id, `PROC "${conf.name}" (source_id ${conf.source_id})`,
      "Check that source_id matches an RX audio ID. Video IDs are separate.",
      vm.r_t_p_receiver?.runtime_constants?.max_audio_receivers,
    );
    await rx.generic.initiate_readout_on.command.write("FirstStreamPresent");
    if (await rx.media_specific.capabilities.status.read()) continue;
    await rx.media_specific.capabilities.command
      .write({
        read_speed: lock_to_genlock(rx),
        channel_capacity: 16,
        payload_limit: "AtMost1984Bytes",
        supports_clean_switching: true,
      });
    // await rx.row_name.command.write(shorten_label(conf.name));
  }
}

async function setup_processing_chain_video(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof ProcessingChainConfig>,
) {
  async function set_vsrc(
    target_command: any,
    source: VAPI.AT1130.Video.Essence,
  ) {
    const kwl = target_command.parent.raw.kwl as string;
    console.log(
      `[${vm.raw.identify()}] ${kwl}: setting source to ${source.raw.kwl}`,
    );
    if (kwl.includes("sdi") || kwl.includes("transmitter")) {
      return await target_command.write(video_ref(source));
    } else {
      return await target_command.write(source);
    }
  }
  const find_target = () => {
    switch (config.output_type) {
      case "IP-VIDEO":
        return vm.r_t_p_transmitter?.video_transmitters.row(config.output_id)
          .v_src;
      case "SDI":
        return vm.i_o_module?.output.row(config.output_id).sdi.v_src;
      case "IP-AUDIO":
      case "MADI":
        assert(false);
    }
  };

  let target: any = find_target(); // type this out...

  const find_source = () => {
    switch (config.source_type) {
      case "IP-VIDEO":
        return vm.r_t_p_receiver?.video_receivers.row(config.source_id)
          .media_specific.output.video;
      case "SDI":
        return vm.i_o_module?.input.row(config.source_id).sdi.output.video;
      case "SDI2SI":
        return vm.i_o_module?.merger.row(0).output;
      case "PLAYER-VIDEO":
        return vm.re_play?.video.players.row(config.source_id).output.video;
      case "VOID":
        return null;
      case "PLAYER-AUDIO":
      case "IP-AUDIO":
      case "MADI":
        assert(
          false,
          "Audio Only Output shouldn't be a target for video processing",
        );
    }
  };

  let source = find_source(); // type this out...
  const find_splitter = async (v_src: VAPI.AT1130.Video.Essence) => {
    enforce(!!vm.splitter);
    const splitters = await vm.splitter.instances.rows();
    console.log(
      `[${vm.raw.identify()}] Searching for Splitter with v_src == ${
        v_src.raw.kwl
      }`,
    );
    for (const splitter of splitters) {
      const v_src_split = await splitter.v_src.status.read();
      if (v_src.raw.kwl == v_src_split?.raw.kwl) return splitter;
    }
    return null;
  };

  if (config.splitter_phase !== null) {
    enforce(!!source);
    console.log(
      `[${vm.raw.identify()}] ${
        config.name
      }: Using Splitter; ignoring cc3d and delay... (todo)`,
    );
    let maybe_splitter = await find_splitter(source);
    console.log(
      `[${vm.raw.identify()}] ${config.name} -> ${maybe_splitter?.raw.kwl}`,
    );
    if (!maybe_splitter) {
      maybe_splitter = await vm.splitter!.instances.create_row({
        name: `${shorten_label(config.name)}.SPL`,
      });
      await maybe_splitter.v_src.command.write(source);
    }
    console.log(
      `[${vm.raw.identify()}] ${config.name}: Splitter in use: ${
        maybe_splitter?.raw.kwl
      }`,
    );
    await set_vsrc(
      target.command,
      maybe_splitter.outputs.row(config.splitter_phase % 4),
    );
    return;
  }

  if (config.lut_name !== null) {
    console.log(`[${vm.raw.identify()}] ${config.name}: Adding CC3D...`);
    try {
      const cc3d = await vm.color_correction?.cc3d.create_row({});
      await cc3d?.row_name.command
        .write(`${shorten_label(config.name)}.CC3D`)
        .catch((_) => {});
      await cc3d?.reserve_uhd_resources.command.write(
        config.video_format == "12G" || config.video_format == "6G",
      );
      const fallback_lut = "3-NBCU_HLG2SDR_DL_v1";
      try {
        await cc3d?.lut_name.command.write(config.lut_name);
      } catch (e) {
        await cc3d?.lut_name.command.write(fallback_lut);
      }
      await set_vsrc(target?.command, enforce_nonnull(cc3d?.output));
      target = cc3d?.v_src;
    } catch (e) {
      console.log(
        `[${vm.raw.identify()}] ${config.name}: CC3D Setup failed: `,
        e,
      );
      throw e;
    }
  }

  const video_delay =
    config.delay_video_frames != null
      ? {
          variant: "Frames" as const,
          value: { frames: config.delay_video_frames },
        }
      : config.delay_video_ms != null
        ? {
            variant: "Time" as const,
            value: { time: new Duration(config.delay_video_ms, "ms") },
          }
        : null;
  let pending_delay_output: any = null;
  if (video_delay !== null) {
    console.log(`[${vm.raw.identify()}] ${config.name}: Adding Delay...`);
    try {
      const delay = await vm.re_play?.video.delays.create_row();
      await delay?.row_name.command
        .write(`${shorten_label(config.name)}.DLY`)
        .catch((_) => {});
      await delay?.capabilities.command.write({
        delay_mode: "FrameSync_Freeze",
        capacity: video_delay,
        input_caliber: {
          variant: "Single",
          value: {
            add_blanking: true,
            constraints: {
              variant: "Bandwidth",
              value: {
                max_bandwidth:
                  config.video_format === "12G"
                    ? "b12_0Gb"
                    : config.video_format === "6G"
                      ? ("b6_0Gb" as VAPI.Definitions.Bandwidth)
                      : config.video_format === "1.5G"
                        ? "b1_5Gb"
                        : "b3_0Gb",
              },
            },
          },
        },
      });
      const out = await delay?.outputs.create_row();
      await set_vsrc(target.command, out!.video);
      target = delay?.inputs.row(0).v_src;
      pending_delay_output = out;
    } catch (e) {
      console.log(
        `[${vm.raw.identify()}] ${config.name}: Delay Setup failed: `,
        e,
      );
      throw e;
    }
  }

  if (source) await set_vsrc(target.command, source);
  if (pending_delay_output !== null) {
    // Time-based Replay offsets need an established input standard before the
    // device can calculate and report the effective delay.
    await pending_delay_output.t_src.command.write(
      vm.genlock!.instances.row(0).backend.output,
    );
    // The SDK's default validator compares the requested total delay with the
    // additional buffer offset reported by status. Frame-sync latency is not
    // included in that status, so valid time commands can otherwise time out.
    await pending_delay_output.delay.offset.command.write(video_delay, {
      retry_until: { criterion: "return-immediately" },
    });
  }
}
async function setup_processing_chain_audio(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof ProcessingChainConfig>,
) {
  const find_target = () => {
    switch (config.output_type) {
      case "MADI":
      case "SDI":
        return vm.i_o_module?.output.row(config.output_id).a_src;
      case "IP-AUDIO":
        return vm.r_t_p_transmitter?.audio_transmitters.row(config.output_id)
          .a_src;
      case "IP-VIDEO":
        assert(false);
    }
  };

  const prepare_target = async () => {
    switch (config.output_type) {
      case "MADI":
        await vm.i_o_module?.output
          .row(config.output_id)
          .mode.command.write("MADI");
        break;
      case "SDI":
        await vm.i_o_module?.output
          .row(config.output_id)
          .mode.command.write("SDI");
        await vm.i_o_module?.output
          .row(config.output_id)
          .sdi.embedded_audio.command.write([
            "Embed",
            "Embed",
            "Embed",
            "Embed",
            "Off",
            "Off",
            "Off",
            "Off",
          ]);
        break;
      case "IP-AUDIO":
      case "IP-VIDEO":
    }
  };

  async function set_asrc(
    target_command: any,
    source: VAPI.AT1130.Audio.Essence,
  ) {
    const kwl = target_command.parent.raw.kwl as string;
    console.log(
      `[${vm.raw.identify()}] ${kwl}: setting source to ${source.raw.kwl}`,
    );
    if (kwl.includes("i_o_module") || kwl.includes("transmitter")) {
      return await target_command.write(audio_ref(source));
    } else {
      return await target_command.write(source);
    }
  }
  let target: any = find_target();
  await prepare_target();
  enforce(!!target, "Target is not present");
  const gain = await vm.audio_gain!.instances.create_row();
  await gain.row_name.command
    .write(
      `${shorten_label(config.name)}.LVL.${config.output_type.toString()[0]}`,
    )
    .catch((_) => {});
  await set_asrc(target?.command, gain.output);
  target = gain.a_src;

  if (
    config.delay_audio_ms != null &&
    ((await vm.system.selected_fpga.read()) !== "AUDIO_100GbE" ||
      (config.channel_count && config.channel_count > 16))
  ) {
    const delay = await vm.re_play?.audio.delays.create_row();
    await delay!.row_name.command
      .write(`${shorten_label(config.name)}.DLY`)
      .catch((_) => {});
    await delay?.capabilities.num_channels.command
      .write(config.channel_count);
    await delay?.capabilities.capacity.command
      .write({
        variant: "Time",
        value: { time: new Duration(config.delay_audio_ms, "ms") },
      });
    await delay?.num_outputs.write(1);
    await delay?.outputs
      .row(0)
      .time.t_src.command.write(vm.genlock!.instances.row(0).backend.output);

    await set_asrc(target?.command, delay!.outputs.row(0).audio);
    target = delay?.inputs.a_src;
  }

  if (
    config.delay_audio_ms != null &&
    (await vm.system.selected_fpga.read()) === "AUDIO_100GbE" &&
    config.channel_count &&
    config.channel_count <= 16
  ) {
    const delay = await vm.audio_engine!.delay.create_row();
    await delay!.row_name.command
      .write(`${shorten_label(config.name)}.DLY`)
      .catch((_) => {});
    const input_proxy = await vm.audio_gain?.instances.create_row();
    await input_proxy!.row_name.command
      .write(`${shorten_label(config.name)}.PROXY`)
      .catch((_) => {});
    await delay.capabilities.command.write({
      channels: config.channel_count,
      only_internal_inputs: false,
      taps: 1,
      control: "INDIVIDUAL_CHANNELS",
      mode: "Basic",
    });
    const for_delay: VAPI.AudioEngine.DelayParameter[] =
      new Array<VAPI.AudioEngine.DelayParameter>(16).fill({
        variant: "Time",
        value: {
          time: new Duration(Math.min(config.delay_audio_ms, 2700), "ms"),
        },
      });
    await delay.delay.write(for_delay);
    await delay.set_input(input_proxy!.output);
    await set_asrc(target?.command, delay!.output);
    target = input_proxy?.a_src;
  }

  const shuffler = enforce_nonnull(
    await vm.audio_shuffler?.instances.create_row({}),
  );
  await shuffler.row_name.command
    .write(
      `${shorten_label(config.name)}.SHF.${config.output_type.toString()[0]}`,
    )
    .catch((_) => {
      console.log("Error renaming shuffler", _);
    });
  await shuffler.genlock.command.write(vm.genlock!.instances.row(0));
  await shuffler.cross_fade.write(new Duration(30, "ms"));
  await set_asrc(target?.command, shuffler!.output);

  const find_source = () => {
    switch (config.source_type) {
      case "PLAYER-AUDIO":
        return vm.re_play!.audio.players.row(config.source_id).output.audio;
      case "IP-AUDIO":
        return vm.r_t_p_receiver!.audio_receivers.row(config.source_id)
          .media_specific.output.audio;
      case "MADI":
        return vm.i_o_module?.input.row(config.source_id).madi.output;
      case "SDI":
        return vm.i_o_module?.input.row(config.source_id).sdi.output.audio;
      case "VOID":
        return null;
      case "SDI2SI":
      case "IP-VIDEO":
      case "PLAYER-VIDEO":
        assert(
          false,
          "Audio Only Output shouldn't be a target for video processing",
        );
    }
  };
  let source = find_source(); // type this out...
  if (!!!source) return;
  const multiple_of_16 = (num: number) => {
    return (num + 15) & ~15;
  };
  if (config.samplerate_converter === true && config.channel_count != 0) {
    console.log(`[${vm.raw.identify()}] Setting up SRC`);
    const src = await vm.sample_rate_converter?.instances.create_row();
    await src!.row_name.command
      .write(`${shorten_label(config.name)}.SRC`)
      .catch((_) => {});
    await src?.settings.channel_capacity.command.write(
      multiple_of_16(config.channel_count),
    );
    await src?.settings.t_src.command.write(
      vm.genlock!.instances.row(0).backend.output,
    );
    await src?.a_src.command.write(source);
    await src?.active.command.write(true);

    source = src!.output;
  }

  const shuffler_src = await shuffler.a_src.status.read();
  shuffler_src.fill(null);
  for (const idx of range(0, 80)) {
    shuffler_src[idx] = source.channels.reference_to_index(idx);
  }
  await shuffler.a_src.command.write(shuffler_src);
}
async function setup_processing_chain(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof ProcessingChainConfig>,
) {
  console.log(
    `[${vm.raw.identify()}] Setting up processing chain (${
      config.flow_type
    }) "${config.name}" from ${config.source_type}/${config.source_id} to ${
      config.output_type
    }/${config.output_id}`,
  );
  if (config.source_type == "VOID") {
    if (config.flow_type == "Video" || config.output_type == "IP-VIDEO") {
      await setup_processing_chain_video(vm, config);
      return;
    }
    if (
      config.flow_type == "Audio" ||
      config.output_type == "IP-AUDIO" ||
      config.output_type == "MADI"
    ) {
      await setup_processing_chain_audio(vm, config);
      return;
    }
  }
  if (
    config.source_type == "IP-VIDEO" ||
    config.source_type == "PLAYER-VIDEO" ||
    config.flow_type === "Video"
  ) {
    await setup_processing_chain_video(vm, config);
    return;
  }
  if (
    config.source_type == "IP-AUDIO" ||
    config.source_type == "PLAYER-AUDIO" ||
    config.flow_type === "Audio"
  ) {
    await setup_processing_chain_audio(vm, config);
    return;
  }
}
export async function setup_processing_chains(
  vm: VAPI.AT1130.Root,
  config: z.infer<typeof ProcessingChainConfig>[],
  on_progress?: StepProgressReporter,
) {
  refine_config(config);
  console.log(`Preparing ${config.length} Processors`);
  const rtp_audio_ins = config
    .filter((c) => c.source_type === "IP-AUDIO")
    .filter(unique_by("source_id"));
  const rtp_video_ins = config
    .filter((c) => c.source_type === "IP-VIDEO")
    .filter(unique_by("source_id"));
  const sdi_ins = config
    .filter((c) => c.source_type === "SDI")
    .filter(unique_by("source_id"));
  const sdi_outs = config
    .filter((c) => c.output_type === "SDI")
    .filter(unique_by("output_id"));
  const madi_ins = config
    .filter((c) => c.source_type === "MADI")
    .filter(unique_by("source_id"));
  const madi_outs = config
    .filter((c) => c.output_type === "MADI")
    .filter(unique_by("output_id"));
  const video_players = config
    .filter((c) => c.source_type === "PLAYER-VIDEO")
    .filter(unique_by("source_id"));
  const audio_players = config
    .filter((c) => c.source_type === "PLAYER-AUDIO")
    .filter(unique_by("source_id"));
  const rtp_video_outs = config
    .filter((c) => c.output_type === "IP-VIDEO")
    .filter(unique_by("output_id"));
  const rtp_audio_outs = config
    .filter((c) => c.output_type === "IP-AUDIO")
    .filter(unique_by("output_id"));

  // set up necessary scaffolding for routing only; no  addresses/interfaces etc are set up!
  on_progress?.(0, config.length + 1, "processors preparing");
  await validate_physical_io_capacity(config, vm);
  await prepare_audio_rx(rtp_audio_ins, vm);
  await prepare_video_rx(rtp_video_ins, vm);
  await prepare_video_players(video_players, vm);
  await prepare_audio_players(audio_players, vm);
  await prepare_sdi_ins(sdi_ins, vm);
  await prepare_sdi_outs(sdi_outs, vm);
  await prepare_madi_outs(madi_outs, vm);
  await prepare_madi_ins(madi_ins, vm);
  await prepare_video_tx(rtp_video_outs, vm);
  await prepare_audio_tx(rtp_audio_outs, vm);
  on_progress?.(1, config.length + 1, "processors routing");

  const num_cc3d = config.filter((c) => c.lut_name).length;
  const num_src = config.filter((c) => c.samplerate_converter).length;
  const num_vdel = config
    .filter((c) => c.flow_type === "Video")
    .filter((c) => c.output_type === "SDI" || c.output_type === "IP-VIDEO")
    .filter(
      (c) => c.delay_video_frames != null || c.delay_video_ms != null,
    ).length;
  const num_adel = config
    .filter((c) => c.flow_type === "Audio")
    .filter(
      (c) =>
        c.output_type === "SDI" ||
        c.output_type === "IP-AUDIO" ||
        c.output_type === "MADI",
    )
    .filter((c) => c.delay_audio_ms != null).length;
  const num_vtx = config
    .filter((c) => c.output_type === "IP-VIDEO")
    .filter(unique_by("output_id")).length;
  const num_atx = config
    .filter((c) => c.output_type === "IP-AUDIO")
    .filter(unique_by("output_id")).length;
  const num_vrx = config
    .filter((c) => c.source_type === "IP-VIDEO")
    .filter(unique_by("source_id")).length;
  const num_arx = config
    .filter((c) => c.source_type === "IP-AUDIO")
    .filter(unique_by("source_id")).length;

  const table = [];
  table.push({
    name: "CC3D",
    allocated: num_cc3d,
    max: vm.color_correction?.runtime_constants.num_3d_color_correction ?? 0,
  });
  table.push({
    name: "Video-Delay",
    allocated: num_vdel,
    max: 16,
  });
  table.push({
    name: "Audio-Delay",
    allocated: num_adel,
    max: 256,
  });
  table.push({
    name: "SRC",
    allocated: num_src,
    max: 72,
  });
  table.push({
    name: "Video-IP-TX",
    allocated: num_vtx,
    max: vm.r_t_p_transmitter?.runtime_constants.num_videotransmitters ?? 0,
  });
  table.push({
    name: "Video-IP-TX",
    allocated: num_vtx,
    max: vm.r_t_p_transmitter?.runtime_constants.num_videotransmitters ?? 0,
  });
  table.push({
    name: "Audio-IP-TX",
    allocated: num_atx,
    max: vm.r_t_p_transmitter?.runtime_constants.num_audiotransmitters ?? 0,
  });
  table.push({
    name: "Video-IP-RX",
    allocated: num_vrx,
    max: vm.r_t_p_receiver?.runtime_constants.max_video_receivers ?? 0,
  });
  table.push({
    name: "Audio-IP-RX",
    allocated: num_arx,
    max: vm.r_t_p_receiver?.runtime_constants.max_audio_receivers ?? 0,
  });

  console.table(table);

  for (const [index, conf] of config.entries()) {
    on_progress?.(index + 1, config.length + 1, `processors ${conf.name}`);
    try {
      await setup_processing_chain(vm, conf);
    } catch (error) {
      throw new Error(`Processing chain "${conf.name}" failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  on_progress?.(config.length + 1, config.length + 1, "processors complete");
  console.table(table);
}

async function setup_follower_relations(vm: VAPI.AT1130.Root) {
  const players_audio = (await vm.re_play?.audio.players.rows()) ?? [];
  const players_video = (await vm.re_play?.video.players.rows()) ?? [];

  for (const player of players_audio) {
    const name = await player.row_name.status.read();
    const maybe_leader =
      (await asyncFind(players_video, async (pv) => {
        const name_leader = await pv.row_name.status.read();
        return name === name_leader;
      })) ?? null;
    if (maybe_leader) {
      await player.gang.video.leader.command.write(maybe_leader);
    }
  }
}
