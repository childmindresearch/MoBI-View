"""Module providing the MainAppPresenter class for MoBI_View."""

import logging
from typing import Any, Dict, List, Sequence

from MoBI_View.core import data_inlet, exceptions

logger = logging.getLogger("MoBI-View.presenters.main_app_presenter")


class MainAppPresenter:
    """Presenter managing data inlets and delivering plot data.

    This class processes data from DataInlet instances and provides data for
    consumption by external systems (e.g., web servers).

    Attributes:
        data_inlets: A list of DataInlet instances for data acquisition. Polling
            removes the inlet of a lost stream; discovery appends new inlets.
    """

    def __init__(
        self,
        data_inlets: List[data_inlet.DataInlet],
    ) -> None:
        """Initializes the MainAppPresenter with the given data inlets.

        Args:
            data_inlets: A list of DataInlet instances for data acquisition.
        """
        self.data_inlets: List[data_inlet.DataInlet] = data_inlets

    def poll_data(self) -> List[Dict[str, Any]]:
        """Polls each DataInlet for new data and returns plot data.

        The inlet of a lost stream is removed, so it is no longer polled and
        discovery can add the stream again if it reappears.

        Returns:
            List of plot data dictionaries, one per inlet that has new samples.
            Each dictionary contains samples, LSL timestamps, and stream metadata.
            An LSL timestamp is a sample time in seconds on the source computer's
            monotonic LSL clock, not a Unix date/time or network arrival time.
            These raw timestamps are forwarded without clock-offset correction;
            clocks on different computers may have different offsets.

        Raises:
            InvalidChannelCountError: If the received data has an unexpected number
                of channels.
            InvalidChannelFormatError: If the data format from the stream doesn't
                match the expected format.
            ValueError: If inlet timestamps are not finite and strictly increasing.
            Exception: For any other unexpected errors during data polling.
        """
        results = []
        # A copy, because a lost inlet is removed from the list mid-poll.
        for inlet in list(self.data_inlets):
            try:
                samples, timestamps = inlet.pull_chunk()
                if not samples:
                    continue
                plot_data = self.on_data_updated(
                    inlet.stream_name,
                    inlet.stream_type,
                    samples,
                    timestamps,
                    inlet.channel_info["labels"],
                    inlet.channel_info["units"],
                    inlet.nominal_srate,
                )
                results.append(plot_data)
            except exceptions.StreamLostError:
                self._remove_lost_inlet(inlet)
            except exceptions.InvalidChannelCountError:
                raise
            except exceptions.InvalidChannelFormatError:
                raise
            except Exception:
                raise
        return results

    def _remove_lost_inlet(self, inlet: data_inlet.DataInlet) -> None:
        """Stops polling an inlet whose stream source is gone.

        Polling runs on the broadcaster's thread while the Discover command
        appends inlets on the server's event loop thread. Removing the one inlet
        with list.remove, rather than rebuilding the list, cannot discard an
        inlet appended meanwhile. Once no reference remains, the inlet's pylsl
        object is destroyed, which closes its connection.

        Args:
            inlet: The inlet whose pull reported its stream lost.
        """
        if inlet in self.data_inlets:
            self.data_inlets.remove(inlet)
        logger.info(
            "Stream %r was lost; Discover adds it again if it reappears.",
            inlet.stream_name,
        )

    def on_data_updated(
        self,
        stream_name: str,
        stream_type: str,
        samples: Sequence[Sequence[data_inlet.SampleValue]],
        timestamps: List[float],
        channel_labels: List[str],
        channel_units: List[str],
        nominal_srate: float = 0.0,
    ) -> Dict[str, Any]:
        """Builds a self-describing record for the entire drained chunk.

        Each record includes the stream name/type, channel labels/units, and
        declared sampling rate alongside samples and timestamps. This lets
        clients identify the stream and interpret its columns without needing a
        separate metadata message. Many sources stamp a whole chunk of samples at
        nearly the same instant, so clients need the declared rate to space
        regular samples evenly for display.

        Args:
            stream_name: Identifier for the data source.
            stream_type: Source-defined LSL content-type string (e.g., EEG or
                Markers). LSL permits custom labels, so this is not a closed enum.
            samples: New samples, each a list of numeric or string channel values.
            timestamps: Original sample times in seconds on the source's LSL
                clock (not Unix time), one timestamp per sample row.
            channel_labels: List of labels for each channel in the sample.
            channel_units: List of units for each channel in the sample.
            nominal_srate: Declared sampling rate in Hz; 0.0 marks an irregular
                stream.

        Returns:
            Dictionary containing the samples, timestamps, and stream metadata.
        """
        plot_data = {
            "stream_name": stream_name,
            "stream_type": stream_type,
            "samples": samples,
            "timestamps": timestamps,
            "channel_labels": channel_labels,
            "channel_units": channel_units,
            "nominal_srate": nominal_srate,
        }
        return plot_data
