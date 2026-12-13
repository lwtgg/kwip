"""Run with python -m unittest discover -s tests."""

import unittest

from generation_first_browser import expand


class GenerationFirstDecoderTest(unittest.TestCase):
    # Serialized by devalue.stringify with Nuxt's Reactive reducer
    # (value => isReactive(value) && toRaw(value)).
    def test_null_prototype_object(self):
        values = [['null', 'score', 1, 'abbreviation', 2], 2, 'HME']
        self.assertEqual(expand(values, 0), {'score': 2, 'abbreviation': 'HME'})

    def test_reactive_object_with_nested_null_prototype_object(self):
        values = [['Reactive', 1], {'match': 2}, ['null', 'score', 3, 'abbreviation', 4], 2, 'HME']
        self.assertEqual(expand(values, 0), {'match': {'score': 2, 'abbreviation': 'HME'}})

    def test_plain_objects_arrays_and_negative_references(self):
        values = [{'data': 1}, [2, -1, 3, 4, 5], True, None, 'Reactive', 'null']
        self.assertEqual(expand(values, 0), {'data': [True, None, None, 'Reactive', 'null']})
